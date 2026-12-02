import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import type { PrintOutcome } from './lan.js';
import { type LogRecord, setLogSink } from './log.js';
import { queue, type AttemptEntry } from './queue.js';
import { resetRegistryCache, type PrinterRecord } from './registry.js';
import { handlePrint, relayFallbacks, wireResult } from './relay.js';
import { networkTransport } from './transports/index.js';

/*
 * The relay's side of failover (KITCHEN_FAILOVER_CONTRACT.md §4.4): the work frame's
 * `fallback_printer_id` / `fallback_target_ip` / `fallback_target_port` become the job's backup, and
 * the result reported to the server says which printer took it.
 *
 * Process-wide queue (the one `handlePrint` submits to), with the network driver replaced by a fake
 * that refuses for the primary and accepts everywhere else.
 */

const BASE = 'http://relay.test';
const TOKEN = 'failover-secret';
type PrintWork = Parameters<typeof handlePrint>[2];

const records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
let dir = '';
let keepAlive: NodeJS.Timeout;
let fetchMock: { mock: { restore(): void } };
let sendMock: { mock: { restore(): void } };
const posts: { id: string; body: Record<string, any> }[] = [];
const sentTo: string[] = [];
const realFetch = globalThis.fetch;

const printers: PrinterRecord[] = [
  { id: 'kitchen', name: 'Kitchen', transport: 'network', type: 'receipt', language: 'escpos', enabled: true, address: '192.168.1.51', port: 9100, dots_per_line: 576 },
  { id: 'kitchen-backup', name: 'Kitchen backup', transport: 'network', type: 'receipt', language: 'escpos', enabled: true, address: '192.168.1.52', port: 9100, dots_per_line: 576 },
  { id: 'labels', name: 'Labels', transport: 'network', type: 'label', language: 'tspl', enabled: true, address: '192.168.1.53', port: 9100 },
];

before(() => {
  restoreLog = setLogSink((r) => records.push(r));
  keepAlive = setInterval(() => undefined, 1_000);
  dir = mkdtempSync(join(tmpdir(), 'hankha-relay-failover-'));
  process.env.PRINT_BRIDGE_STATE_DIR = dir;
  writeFileSync(join(dir, 'printers.json'), JSON.stringify({ version: 1, printers }));
  resetRegistryCache();
  sendMock = mock.method(networkTransport, 'send', async (printer: PrinterRecord): Promise<PrintOutcome> => {
    sentTo.push(printer.id);
    if (printer.id === 'kitchen') return { ok: false, reason: 'connect-refused', printed_certainty: 'none', detail: 'ECONNREFUSED', duration_ms: 1 };
    return { ok: true, duration_ms: 1 };
  });
  fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(BASE)) return realFetch(input as string, init);
    posts.push({ id: url.split('/jobs/')[1]?.split('/')[0] ?? url, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(null, { status: 200 });
  });
});
after(async () => {
  clearInterval(keepAlive);
  fetchMock.mock.restore();
  sendMock.mock.restore();
  await queue().drain(200);
  delete process.env.PRINT_BRIDGE_STATE_DIR;
  resetRegistryCache();
  rmSync(dir, { recursive: true, force: true });
  restoreLog?.();
});
beforeEach(() => {
  posts.length = 0;
  sentTo.length = 0;
});

let n = 0;
function frame(extra: Record<string, unknown>): PrintWork {
  n += 1;
  return {
    type: 'print',
    job: {
      job_id: `relay-fo-${n}`,
      client_job_id: `client-${n}`,
      printer_id: 'kitchen',
      kind: 'KITCHEN',
      target_ip: null,
      target_port: 9100,
      payload_base64: Buffer.from(`TICKET-${n}`).toString('base64'),
      payload_sha256: '0'.repeat(64),
      attempt: 1,
      claim_expires_at: new Date(Date.now() + 60_000).toISOString(),
      ...extra,
    },
  } as PrintWork;
}

async function reported(id: string, timeoutMs = 6_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const post = posts.find((p) => p.id === id);
    if (post) return post.body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no result reported for ${id}`);
}

describe('relay work frame with a fallback', () => {
  it('fallback_printer_id: printed on the backup, and the result says so', async () => {
    const work = frame({ fallback_printer_id: 'kitchen-backup' });
    await handlePrint(BASE, TOKEN, work);
    const result = await reported((work as any).job.job_id);
    assert.equal(result.ok, true);
    assert.equal(result.printed_on, 'backup');
    assert.equal(result.printer_id_used, 'kitchen-backup');
    assert.equal(result.failed_over, true);
    assert.equal(result.attempt, 1);
    assert.deepEqual(result.attempt_log.map((a: AttemptEntry) => [a.target_index, a.printer_id, a.ok]), [
      [0, 'kitchen', false], [0, 'kitchen', false], [1, 'kitchen-backup', true],
    ]);
    assert.deepEqual(sentTo, ['kitchen', 'kitchen', 'kitchen-backup']);
  });

  it('fallback_target_ip/port: an address resolves like the primary (registry first, then an ad-hoc dial)', async () => {
    const work = frame({ printer_id: undefined, target_ip: '192.168.1.99', target_port: 9100, fallback_target_ip: '192.168.1.98', fallback_target_port: 9101 });
    // The primary here is an ad-hoc address the fake accepts, so make it refuse by pointing at 'kitchen'.
    (work as any).job.target_ip = '192.168.1.51';
    await handlePrint(BASE, TOKEN, work);
    const result = await reported((work as any).job.job_id);
    assert.equal(result.ok, true);
    assert.equal(result.printed_on, 'backup');
    assert.equal(result.printer_id_used, 'net:192.168.1.98:9101');
  });

  it('a frame without a fallback reports exactly what it always did', async () => {
    const work = frame({ printer_id: 'kitchen-backup' });
    await handlePrint(BASE, TOKEN, work);
    const result = await reported((work as any).job.job_id);
    assert.deepEqual(Object.keys(result).sort(), ['attempt', 'duration_ms', 'ok']);
  });

  it('an unusable fallback is dropped with a log line (unknown id, other printer language)', () => {
    const from = records.length;
    const primary = printers[0] as PrinterRecord;
    const bytes = Buffer.from('x');
    assert.deepEqual(relayFallbacks((frame({ fallback_printer_id: 'nope' }) as any).job, primary, bytes), []);
    assert.deepEqual(relayFallbacks((frame({ fallback_printer_id: 'labels' }) as any).job, primary, bytes), []);
    assert.deepEqual(relayFallbacks((frame({ fallback_target_ip: '8.8.8.8' }) as any).job, primary, bytes), []);
    assert.equal(records.slice(from).filter((r) => r.event === 'jobs.fallback_dropped').length, 3);
    assert.equal(relayFallbacks((frame({}) as any).job, primary, bytes).length, 0);
  });

  it('the result carries at most 10 attempt-log entries', () => {
    const entry = (i: number): AttemptEntry => ({ target_index: i < 2 ? 0 : 1, printer_id: 'p', lane: 'l', at: `t${i}`, ok: false });
    const wired = wireResult({ ok: false, reason: 'connect-refused', printed_certainty: 'none', attempt_log: Array.from({ length: 14 }, (_, i) => entry(i)) });
    assert.equal(wired.attempt_log?.length, 10);
    assert.equal(wired.attempt_log?.[0]?.at, 't0', 'the primary attempts are kept');
    assert.equal(wired.attempt_log?.at(-1)?.at, 't13', 'and the latest');
  });
});
