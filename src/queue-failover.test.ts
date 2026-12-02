import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { PrinterReach } from './keepwarm.js';
import type { PrintOutcome } from './lan.js';
import { type LogRecord, setLogSink } from './log.js';
import type { StatusReading } from './printer-status.js';
import { describeJob, PrintQueue, type JobRecord, type QueueOptions, type SubmitInput } from './queue.js';
import type { PrinterRecord } from './registry.js';
import type { SendOptions } from './transports/transport.js';

/*
 * Kitchen printer failover (docs/printing/KITCHEN_FAILOVER_CONTRACT.md §2-§3), driven through the
 * queue's state machine with a fake transport that answers per printer.
 *
 * The two directions that matter are the same as for retries: a job that provably did not print
 * moves to the backup quickly, and a job that MIGHT have printed never does — the backup printing
 * it too is a second ticket on the pass.
 */

const records: LogRecord[] = [];
setLogSink((r) => records.push(r));
const events = (name: string, from = 0) => records.slice(from).filter((r) => r.event === name);

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hankha-failover-'));
  dirs.push(dir);
  return dir;
}

// The queue's backoff sleeps are unref'd (a bridge must be able to exit mid-backoff), so a test
// waiting on a retry would otherwise watch node's event loop drain under it.
let keepAlive: NodeJS.Timeout;
before(() => {
  keepAlive = setInterval(() => undefined, 1_000);
});
after(() => {
  clearInterval(keepAlive);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function printer(id: string, address: string, extra: Partial<PrinterRecord> = {}): PrinterRecord {
  return {
    id, name: id, transport: 'network', type: 'receipt', language: 'escpos',
    enabled: true, address, port: 9100, dots_per_line: 576, ...extra,
  };
}

const PRIMARY = printer('kitchen', '192.168.1.51');
const BACKUP = printer('kitchen-backup', '192.168.1.52');
const THIRD = printer('bar', '192.168.1.53');
const OTHER = printer('pizza', '192.168.1.54');
const OTHER_BACKUP = printer('pizza-backup', '192.168.1.55');

const ok = (): PrintOutcome => ({ ok: true, duration_ms: 1 });
const refused = (): PrintOutcome => ({
  ok: false, reason: 'connect-refused', printed_certainty: 'none', detail: 'ECONNREFUSED', duration_ms: 1,
});
const unreachable = (): PrintOutcome => ({
  ok: false, reason: 'unreachable', printed_certainty: 'none', detail: 'EHOSTUNREACH', duration_ms: 1,
});
const connectTimeout = (): PrintOutcome => ({
  ok: false, reason: 'connect-timeout', printed_certainty: 'none', detail: 'no answer to the connect', duration_ms: 60,
});
const writeTimeout = (): PrintOutcome => ({
  ok: false, reason: 'write-timeout', printed_certainty: 'unknown', detail: 'stalled after connect', duration_ms: 1,
});
const resetAfterBytes = (): PrintOutcome => ({
  ok: false, reason: 'connection-reset', printed_certainty: 'unknown', detail: 'ECONNRESET after 512 bytes', duration_ms: 1,
} as PrintOutcome);

type Behaviour = PrintOutcome | (() => PrintOutcome | Promise<PrintOutcome>);

/** A fake transport: one behaviour per printer id, and a log of every send. */
class FakeTransport {
  readonly behaviour = new Map<string, Behaviour>();
  readonly sends: { id: string; bytes: string; options?: SendOptions; at: number }[] = [];

  set(id: string, b: Behaviour): this {
    this.behaviour.set(id, b);
    return this;
  }

  count(id: string): number {
    return this.sends.filter((s) => s.id === id).length;
  }

  send = async (p: PrinterRecord, bytes: Buffer, _timeoutMs: number, options?: SendOptions): Promise<PrintOutcome> => {
    this.sends.push({ id: p.id, bytes: bytes.toString(), options, at: Date.now() });
    const b = this.behaviour.get(p.id) ?? ok;
    return typeof b === 'function' ? b() : b;
  };
}

function makeQueue(fake: FakeTransport, options: QueueOptions = {}): PrintQueue {
  const q = new PrintQueue({ dir: scratch(), send: fake.send, maxAttempts: 3, ...options });
  q.load();
  return q;
}

const payload = Buffer.from('\x1b@TICKET\n');

function withBackup(extra: Partial<SubmitInput> = {}, fallbacks: PrinterRecord[] = [BACKUP]): SubmitInput {
  return {
    source: 'local', printer: PRIMARY, payload,
    fallbacks: fallbacks.map((p) => ({ printer: p })),
    ...extra,
  };
}

describe('failover: the happy and the dead primary', () => {
  it('prints on the primary when it answers: printed_on primary, no failover', async () => {
    const fake = new FakeTransport();
    const q = makeQueue(fake);
    const job = await q.submit(withBackup()).settled;
    assert.equal(job.status, 'done');
    assert.equal(job.printed_on, 'primary');
    assert.equal(job.result?.printed_on, 'primary');
    assert.equal(job.result?.printer_id_used, 'kitchen');
    assert.equal(job.result?.failed_over, false);
    assert.equal(fake.count('kitchen-backup'), 0);
    const view = describeJob(job);
    assert.equal(view.phase, 'completed');
    assert.equal(view.target_index, 0);
    assert.equal(view.failed_over, false);
    assert.deepEqual(view.targets.map((t) => t.printer_id), ['kitchen', 'kitchen-backup']);
    assert.deepEqual(view.targets[1], { printer_id: 'kitchen-backup', name: 'kitchen-backup', address: '192.168.1.52', port: 9100 });
    assert.equal(view.attempt_log.length, 1);
    assert.equal(view.attempt_log[0]?.ok, true);
    assert.equal(view.attempt_log[0]?.lane, 'net:192.168.1.51:9100');
  });

  for (const [name, outcome] of [
    ['refused', refused],
    ['unreachable', unreachable],
    ['connect-timeout', connectTimeout],
  ] as const) {
    it(`primary ${name} → the backup prints it, after the quick-try budget, at once`, async () => {
      const fake = new FakeTransport().set('kitchen', outcome);
      const q = makeQueue(fake);
      const from = records.length;
      const started = Date.now();
      const job = await q.submit(withBackup()).settled;
      assert.equal(job.status, 'done');
      assert.equal(fake.count('kitchen'), 2, 'two quick tries on the primary');
      assert.equal(fake.count('kitchen-backup'), 1);
      assert.equal(job.printed_on, 'backup');
      assert.equal(job.printer_id_used, 'kitchen-backup');
      assert.equal(job.failed_over, true);
      assert.equal(job.target_index, 1);
      assert.equal(job.attempts, 3);
      assert.deepEqual(
        job.attempt_log?.map((a) => [a.target_index, a.ok, a.reason ?? null, a.certainty ?? null]),
        [[0, false, outcome().reason, 'none'], [0, false, outcome().reason, 'none'], [1, true, null, null]]
      );
      // One backoff (0.5-1 s) between the two primary tries, then none before the backup.
      const backupAt = fake.sends.find((s) => s.id === 'kitchen-backup')?.at ?? 0;
      const lastPrimaryAt = fake.sends.filter((s) => s.id === 'kitchen').at(-1)?.at ?? 0;
      assert.ok(backupAt - lastPrimaryAt < 500, `the backup was tried ${backupAt - lastPrimaryAt}ms after the primary`);
      assert.ok(Date.now() - started < 3_000);
      const failover = events('queue.failover', from);
      assert.equal(failover.length, 1);
      assert.equal(failover[0]?.fields.from_printer_id, 'kitchen');
      assert.equal(failover[0]?.fields.to_printer_id, 'kitchen-backup');
      assert.equal(failover[0]?.fields.from_lane, 'net:192.168.1.51:9100');
      assert.equal(failover[0]?.fields.reason, outcome().reason);
    });
  }

  it('a slow primary spends the budget by time: one attempt past the time budget is enough', async () => {
    const fake = new FakeTransport().set('kitchen', async () => {
      await new Promise((r) => setTimeout(r, 80));
      return connectTimeout();
    });
    const q = makeQueue(fake, { primaryQuickTryMs: 50 });
    const job = await q.submit(withBackup()).settled;
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake.count('kitchen'), 1);
  });

  it('the synchronous route (quick_try 1) switches after ONE primary attempt', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({ persistent: false, retry_window_ms: 5_000, quick_try: 1 })).settled;
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake.count('kitchen'), 1);
    assert.equal(fake.count('kitchen-backup'), 1);
  });

  it('shares a caller-held connect window: the primary gets a share, the backup what is left', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    await q.submit(withBackup({ persistent: false, connect_window_ms: 7_000, connect_stagger_ms: 1_000, quick_try: 1 })).settled;
    const primary = fake.sends.find((s) => s.id === 'kitchen')?.options?.connectTimeoutMs ?? 0;
    const backup = fake.sends.find((s) => s.id === 'kitchen-backup')?.options?.connectTimeoutMs ?? 0;
    assert.ok(primary > 3_000 && primary <= 3_500, `primary connect limit ${primary}`);
    assert.ok(backup > 6_000 && backup <= 7_000, `backup connect limit ${backup}`);
    assert.equal(fake.sends[0]?.options?.connectStaggerMs, 1_000);
  });

  it('caps a durable job\'s connect on a target that has a backup after it, and only there', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    await q.submit(withBackup()).settled;
    assert.equal(fake.sends.find((s) => s.id === 'kitchen')?.options?.connectTimeoutMs, 3_500);
    assert.equal(fake.sends.find((s) => s.id === 'kitchen-backup')?.options, undefined, 'the last target: the driver default');
    await q.submit({ source: 'local', printer: OTHER, payload }).settled;
    assert.equal(fake.sends.find((s) => s.id === 'pizza')?.options, undefined, 'a single-target job: unchanged');
  });

  it('fails over from a retryable: false job too — a backup beats giving up', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({ retryable: false })).settled;
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake.count('kitchen'), 1);
  });

  it('three targets: primary down, middle down → the last one prints it', async () => {
    const fake = new FakeTransport().set('kitchen', refused).set('kitchen-backup', unreachable);
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({}, [BACKUP, THIRD])).settled;
    assert.equal(job.status, 'done');
    assert.equal(job.printed_on, 'backup');
    assert.equal(job.printer_id_used, 'bar');
    assert.equal(job.target_index, 2);
    assert.equal(fake.count('kitchen'), 2);
    assert.equal(fake.count('kitchen-backup'), 1, 'a middle target gets one attempt');
    assert.equal(fake.count('bar'), 1);
  });

  it('backup down after the primary went down: retried on the backup by the normal policy, then done', async () => {
    let backupCalls = 0;
    const fake = new FakeTransport().set('kitchen', refused).set('kitchen-backup', () => (++backupCalls < 2 ? refused() : ok()));
    const q = makeQueue(fake);
    const job = await q.submit(withBackup()).settled;
    assert.equal(job.status, 'done');
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake.count('kitchen'), 2, 'never back to the primary');
    assert.equal(fake.count('kitchen-backup'), 2);
  });
});

describe('failover: both down, and the attempt cap', () => {
  it('both down → failed_all, reported with its whole history, and the job is not lost', async () => {
    const fake = new FakeTransport().set('kitchen', refused).set('kitchen-backup', refused);
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({ job_id: 'both-down-1' })).settled;
    assert.equal(job.status, 'failed');
    assert.equal(job.result?.printed_certainty, 'none');
    assert.equal(job.result?.reason, 'connect-refused');
    assert.equal(job.result?.failed_over, true);
    assert.equal(job.result?.printed_on, undefined);
    const view = describeJob(job);
    assert.equal(view.phase, 'failed_all');
    assert.equal(view.target_index, 1);
    // 2 quick tries on the primary + maxAttempts (3) on the last target. Nothing loops.
    assert.equal(fake.count('kitchen'), 2);
    assert.equal(fake.count('kitchen-backup'), 3);
    assert.equal(job.attempts, 5);
    assert.equal(view.attempt_log.length, 5);
    // Still answerable.
    assert.equal(q.get('both-down-1')?.status, 'failed');
  });

  it('a keyed job that failed on every target is NOT remembered: the same key may try again', async () => {
    const fake = new FakeTransport().set('kitchen', refused).set('kitchen-backup', refused);
    const q = makeQueue(fake, { maxAttempts: 1 });
    const first = await q.submit(withBackup({ dedupe_key: 'ticket-0001-k' })).settled;
    assert.equal(describeJob(first).phase, 'failed_all');
    fake.set('kitchen', ok);
    const again = q.submit(withBackup({ dedupe_key: 'ticket-0001-k' }));
    assert.equal(again.deduplicated, false);
    const second = await again.settled;
    assert.equal(second.status, 'done');
  });

  it('expiry wins: a job whose deadline passed during the primary attempt settles, it is not failed over', async () => {
    const fake = new FakeTransport().set('kitchen', async () => {
      await new Promise((r) => setTimeout(r, 1_100));
      return refused();
    });
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({ ttl_s: 1 })).settled;
    assert.equal(job.status, 'failed');
    assert.equal(job.result?.reason, 'connect-refused');
    assert.equal(fake.count('kitchen-backup'), 0);
    assert.equal(describeJob(job).phase, 'failed_all');
  });
});

describe('failover: never on an unknown outcome', () => {
  for (const [name, outcome] of [['write-timeout', writeTimeout], ['reset after bytes', resetAfterBytes]] as const) {
    it(`${name} on the primary → needs_check, and the backup is never written to`, async () => {
      const fake = new FakeTransport().set('kitchen', outcome);
      const q = makeQueue(fake);
      const from = records.length;
      const job = await q.submit(withBackup()).settled;
      assert.equal(job.status, 'failed');
      assert.equal(job.result?.printed_certainty, 'unknown');
      assert.equal(describeJob(job).phase, 'needs_check');
      assert.equal(fake.count('kitchen'), 1);
      assert.equal(fake.count('kitchen-backup'), 0);
      assert.equal(events('queue.failover', from).length, 0);
      assert.equal(job.result?.failed_over, false);
    });
  }

  it('a printer fault read back AFTER the bytes → needs_check, no failover', async () => {
    const opted = { ...PRIMARY, status_readback: true };
    const fake = new FakeTransport();
    const fault: StatusReading = {
      answered: true, dle_eot: true, gs_r: true, online: true, cover_open: false, paper_end: true,
      paper_near_end: false, error: false, took_ms: 1,
    };
    const q = makeQueue(fake, {
      resolvePrinter: (id) => (id === opted.id ? opted : id === BACKUP.id ? BACKUP : null),
      readStatus: async () => fault,
    });
    const job = await q.submit(withBackup({ printer: opted })).settled;
    assert.equal(job.status, 'failed');
    assert.equal(job.result?.reason, 'printer-fault');
    assert.equal(describeJob(job).phase, 'needs_check');
    assert.equal(fake.count('kitchen-backup'), 0);
  });

  it('copy 1 printed, copy 2 refused → unknown, the backup does not print the copies again', async () => {
    let calls = 0;
    const fake = new FakeTransport().set('kitchen', () => (++calls === 1 ? ok() : refused()));
    const q = makeQueue(fake);
    const job = await q.submit(withBackup({ copies: 2 })).settled;
    assert.equal(job.result?.printed_certainty, 'unknown');
    assert.equal(describeJob(job).phase, 'needs_check');
    assert.equal(fake.count('kitchen-backup'), 0);
  });
});

describe('failover: restarts', () => {
  it('a restart while the job was printing settles it unknown — no failover', async () => {
    const dir = scratch();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake1 = new FakeTransport().set('kitchen', async () => {
      await gate;
      return ok();
    });
    const q1 = new PrintQueue({ dir, send: fake1.send });
    q1.load();
    q1.submit(withBackup({ job_id: 'crash-mid-print' }));
    while (fake1.sends.length === 0) await new Promise((r) => setTimeout(r, 5));

    const fake2 = new FakeTransport();
    const q2 = new PrintQueue({ dir, send: fake2.send });
    q2.load();
    const job = q2.get('crash-mid-print');
    assert.equal(job?.status, 'failed');
    assert.equal(job?.result?.printed_certainty, 'unknown');
    assert.equal(describeJob(job as JobRecord).phase, 'needs_check');
    assert.equal(fake2.sends.length, 0, 'neither target is written to after the restart');
    release();
    await q1.drain(200);
  });

  it('a restart while queued on the backup resumes on the backup', async () => {
    const dir = scratch();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake1 = new FakeTransport().set('kitchen', refused).set('kitchen-backup', async () => {
      await gate;
      return ok();
    });
    const q1 = new PrintQueue({ dir, send: fake1.send });
    q1.load();
    // Something else holds the backup's lane (in memory only), so the failed-over job WAITS there.
    q1.submit({ source: 'local', printer: BACKUP, payload: Buffer.from('HOLDER'), persistent: false });
    const moved = q1.submit(withBackup({ job_id: 'resume-on-backup' }));
    while (moved.job.target_index !== 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(moved.job.status, 'queued');
    assert.equal(describeJob(moved.job).phase, 'redirected');

    const spooled = JSON.parse(readFileSync(join(dir, 'spool', 'resume-on-backup.json'), 'utf8')) as JobRecord;
    assert.equal(spooled.target_index, 1);
    assert.equal(spooled.printer.id, 'kitchen-backup');
    assert.equal(spooled.failed_over, true);

    const fake2 = new FakeTransport();
    const q2 = new PrintQueue({ dir, send: fake2.send });
    q2.load();
    const job = await new Promise<JobRecord>((resolve) => {
      const poll = () => {
        const j = q2.get('resume-on-backup');
        if (j && j.status === 'done') resolve(j);
        else setTimeout(poll, 5);
      };
      poll();
    });
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake2.count('kitchen'), 0, 'never back to the primary');
    assert.equal(fake2.count('kitchen-backup'), 1);
    release();
    await q1.drain(200);
  });

  it('an old spool file without failover fields loads as a single-target job', async () => {
    const dir = scratch();
    const q1 = new PrintQueue({ dir, send: async () => new Promise<PrintOutcome>(() => undefined) });
    // Spooled exactly as a pre-failover Bridge wrote it: no targets/target_index/attempt_log.
    q1.submit({ job_id: 'old-format', source: 'local', printer: PRIMARY, payload });
    const raw = JSON.parse(readFileSync(join(dir, 'spool', 'old-format.json'), 'utf8')) as Record<string, unknown>;
    for (const key of ['targets', 'target_index', 'attempt_log', 'failed_over', 'target_attempts', 'quick_try']) {
      assert.equal(key in raw, false, `${key} is not written for a job without a backup`);
    }
  });
});

describe('failover: dedupe', () => {
  it('a keyed resubmit after a failover replays printed_on — from any terminal, and after a restart', async () => {
    const dir = scratch();
    const fake = new FakeTransport().set('kitchen', refused);
    const q = new PrintQueue({ dir, send: fake.send });
    q.load();
    const first = await q.submit(withBackup({ dedupe_key: 'sale-9000-k0' })).settled;
    assert.equal(first.printed_on, 'backup');
    const sendsBefore = fake.sends.length;

    // A second terminal: same key, and it does not even know about the backup.
    const again = q.submit({ dedupe_key: 'sale-9000-k0', source: 'local', printer: PRIMARY, payload });
    assert.equal(again.deduplicated, true);
    assert.equal(again.job.result?.printed_on, 'backup');
    assert.equal(again.job.result?.printer_id_used, 'kitchen-backup');
    assert.equal(again.job.result?.failed_over, true);
    assert.equal(describeJob(again.job).printed_on, 'backup');
    assert.equal(fake.sends.length, sendsBefore, 'nothing printed twice');

    const q2 = new PrintQueue({ dir, send: fake.send });
    q2.load();
    const afterRestart = q2.submit({ dedupe_key: 'sale-9000-k0', source: 'relay', printer: PRIMARY, payload });
    assert.equal(afterRestart.deduplicated, true);
    assert.equal(afterRestart.job.result?.printed_on, 'backup');
    assert.equal(describeJob(afterRestart.job).failed_over, true);
    assert.equal(fake.sends.length, sendsBefore);
  });

  it('a job_id replay (settled ring) carries printed_on too', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    await q.submit(withBackup({ job_id: 'job-id-replay-1' })).settled;
    const again = q.submit(withBackup({ job_id: 'job-id-replay-1' }));
    assert.equal(again.deduplicated, true);
    assert.equal(again.job.result?.printed_on, 'backup');
  });
});

describe('failover: lanes', () => {
  it('a dead primary does not hold up another kitchen, and order is kept within the lane', async () => {
    const fake = new FakeTransport().set('kitchen', refused).set('pizza', async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ok();
    });
    const q = makeQueue(fake);
    const done: string[] = [];
    const all: Promise<JobRecord>[] = [];
    for (const n of [1, 2, 3, 4]) {
      all.push(q.submit(withBackup({ payload: Buffer.from(`K${n}`) })).settled.then((j) => (done.push(`K${n}`), j)));
      all.push(
        q.submit({ source: 'local', printer: OTHER, payload: Buffer.from(`P${n}`), fallbacks: [{ printer: OTHER_BACKUP }] })
          .settled.then((j) => (done.push(`P${n}`), j))
      );
    }
    const jobs = await Promise.all(all);
    assert.ok(jobs.every((j) => j.status === 'done'));
    // Pizza printed straight away, all of it before the dead kitchen's first ticket moved.
    assert.deepEqual(done.slice(0, 4), ['P1', 'P2', 'P3', 'P4']);
    // The kitchen tickets reached the backup in the order they were sent.
    assert.deepEqual(fake.sends.filter((s) => s.id === 'kitchen-backup').map((s) => s.bytes), ['K1', 'K2', 'K3', 'K4']);
    // Only the first paid the quick-try budget; the rest skipped a primary seen refusing a moment ago.
    assert.equal(fake.count('kitchen'), 2);
    assert.equal(fake.count('pizza-backup'), 0);
  });

  it('the redirected ticket goes ahead of the backup lane\'s own backlog, behind the one on the wire', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const fake = new FakeTransport().set('kitchen', refused).set('kitchen-backup', async () => {
      if (first) {
        first = false;
        await gate;
      }
      return ok();
    });
    const q = makeQueue(fake);
    const own1 = q.submit({ source: 'local', printer: BACKUP, payload: Buffer.from('OWN1') });
    const own2 = q.submit({ source: 'local', printer: BACKUP, payload: Buffer.from('OWN2') });
    const moved = q.submit(withBackup({ payload: Buffer.from('MOVED') }));
    while (moved.job.target_index !== 1) await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all([own1.settled, own2.settled, moved.settled]);
    assert.deepEqual(fake.sends.filter((s) => s.id === 'kitchen-backup').map((s) => s.bytes), ['OWN1', 'MOVED', 'OWN2']);
  });
});

describe('failover: known-down skip and failback', () => {
  it('skips a primary keep-warm saw unreachable, then fails back once it is seen ok', async () => {
    const reach = new Map<string, PrinterReach>();
    const fake = new FakeTransport();
    const q = makeQueue(fake, { reach: (id) => reach.get(id) ?? { reachable: null, last_ok_at: null, checked_at: null } });
    reach.set('kitchen', { reachable: false, last_ok_at: null, checked_at: new Date().toISOString() });

    const from = records.length;
    const skipped = await q.submit(withBackup()).settled;
    assert.equal(skipped.printed_on, 'backup');
    assert.equal(skipped.failed_over, true);
    assert.equal(fake.count('kitchen'), 0, 'the primary was never dialled');
    assert.deepEqual(skipped.attempt_log?.[0], {
      target_index: 0, printer_id: 'kitchen', lane: 'net:192.168.1.51:9100', at: skipped.attempt_log?.[0]?.at,
      ok: false, reason: 'known-down', certainty: 'none', skipped: true,
    });
    assert.equal(events('queue.known_down_skip', from).length, 1);

    const now = new Date().toISOString();
    reach.set('kitchen', { reachable: true, last_ok_at: now, checked_at: now });
    const back = await q.submit(withBackup()).settled;
    assert.equal(back.printed_on, 'primary');
    assert.equal(back.failed_over, false);
    assert.equal(events('queue.failback', from).length, 1);
  });

  it('a stale sighting (older than a minute) is not "down"', async () => {
    const fake = new FakeTransport();
    const old = new Date(Date.now() - 61_000).toISOString();
    const q = makeQueue(fake, { reach: () => ({ reachable: false, last_ok_at: null, checked_at: old }) });
    const job = await q.submit(withBackup()).settled;
    assert.equal(job.printed_on, 'primary');
  });

  it('does not skip when the backup is known-down as well', async () => {
    const fake = new FakeTransport();
    const now = new Date().toISOString();
    const q = makeQueue(fake, { reach: () => ({ reachable: false, last_ok_at: null, checked_at: now }) });
    const job = await q.submit(withBackup()).settled;
    assert.equal(job.printed_on, 'primary');
    assert.equal(fake.count('kitchen-backup'), 0);
  });

  it('a primary that printed since it was seen down is preferred again', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake, { maxAttempts: 1 });
    // The queue's own sighting: a single-target job to the primary fails.
    await q.submit({ source: 'local', printer: PRIMARY, payload }).settled;
    const skipped = await q.submit(withBackup()).settled;
    assert.equal(skipped.attempt_log?.[0]?.skipped, true);
    fake.set('kitchen', ok);
    await q.submit({ source: 'local', printer: PRIMARY, payload }).settled;
    const back = await q.submit(withBackup()).settled;
    assert.equal(back.printed_on, 'primary');
  });
});

describe('failover: registry re-resolve per target', () => {
  it('a removed primary fails over at once instead of settling', async () => {
    const fake = new FakeTransport();
    const registry = new Map([[BACKUP.id, BACKUP]]);
    const q = makeQueue(fake, { resolvePrinter: (id) => registry.get(id) ?? null });
    const job = await q.submit({
      source: 'local', printer: PRIMARY, payload, dedupe_key: 'removed-primary-1', registry_id: true,
      fallbacks: [{ printer: BACKUP, registry_id: true }],
    }).settled;
    assert.equal(job.status, 'done');
    assert.equal(job.printed_on, 'backup');
    assert.equal(fake.count('kitchen'), 0);
    assert.equal(job.attempt_log?.[0]?.reason, 'device-missing');
  });

  it('a disabled backup (last target) settles as a plain none failure', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const registry = new Map([[PRIMARY.id, PRIMARY], [BACKUP.id, { ...BACKUP, enabled: false }]]);
    const q = makeQueue(fake, { resolvePrinter: (id) => registry.get(id) ?? null });
    const job = await q.submit({
      source: 'local', printer: PRIMARY, payload, dedupe_key: 'disabled-backup-1', registry_id: true,
      fallbacks: [{ printer: BACKUP, registry_id: true }],
    }).settled;
    assert.equal(job.status, 'failed');
    assert.equal(job.result?.reason, 'device-missing');
    assert.equal(job.result?.printed_certainty, 'none');
    assert.equal(fake.count('kitchen-backup'), 0);
    assert.equal(describeJob(job).phase, 'failed_all');
  });

  it('a backup rendered for its own head prints its own bytes', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake);
    await q.submit(withBackup({ fallbacks: [{ printer: BACKUP, payload: Buffer.from('NARROW') }] })).settled;
    assert.equal(fake.sends.find((s) => s.id === 'kitchen-backup')?.bytes, 'NARROW');
  });
});

describe('failover: jobs without a backup are unchanged', () => {
  it('a single-target job carries no failover fields, in its record or its result', async () => {
    const fake = new FakeTransport();
    const q = makeQueue(fake);
    const job = await q.submit({ source: 'local', printer: PRIMARY, payload }).settled;
    for (const key of ['targets', 'target_index', 'attempt_log', 'failed_over', 'printed_on', 'printer_id_used', 'target_attempts']) {
      assert.equal(key in job, false, `${key} on a single-target job`);
    }
    assert.deepEqual(Object.keys(job.result ?? {}).sort(), ['duration_ms', 'ok']);
    const view = describeJob(job);
    assert.equal(view.phase, 'completed');
    assert.equal(view.printed_on, 'primary');
    assert.deepEqual(view.attempt_log, []);
    assert.equal(view.targets.length, 1);
  });

  it('a backup at the primary\'s own address collapses into it: the job stays single-target', async () => {
    const fake = new FakeTransport().set('kitchen', refused);
    const q = makeQueue(fake, { maxAttempts: 1 });
    const alias = printer('kitchen-alias', PRIMARY.address as string);
    const job = await q.submit(withBackup({}, [alias])).settled;
    assert.equal(job.targets, undefined);
    assert.equal(describeJob(job).phase, 'failed');
  });

  it('phases for a single-target job: queued, retrying, failed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fake = new FakeTransport().set('kitchen', async () => {
      calls += 1;
      if (calls === 1) return refused();
      await gate;
      return refused();
    });
    const q = makeQueue(fake, { maxAttempts: 2 });
    const sub = q.submit({ source: 'local', printer: PRIMARY, payload });
    // Behind it in the same lane, not yet tried.
    const behind = q.submit({ source: 'local', printer: PRIMARY, payload, retryable: false });
    assert.equal(describeJob(behind.job).phase, 'queued');
    while (calls < 1 || sub.job.status !== 'queued') await new Promise((r) => setTimeout(r, 2));
    assert.equal(describeJob(sub.job).phase, 'retrying');
    while (calls < 2) await new Promise((r) => setTimeout(r, 5));
    assert.equal(describeJob(sub.job).phase, 'printing');
    release();
    const job = await sub.settled;
    assert.equal(describeJob(job).phase, 'failed');
    await behind.settled;
  });
});
