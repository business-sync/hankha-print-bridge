import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setLogSink } from './log.js';
import { resetRegistryCache } from './registry.js';
import { createBridgeServer } from './server.js';
import { LanIpPrinter, privateLanIp } from './test-support/lan-ip-printer.js';

/*
 * Failover through the local HTTP routes (KITCHEN_FAILOVER_CONTRACT.md §4.1, §4.2, §4.5), end to end:
 * a real Bridge server, the real queue and the real network driver, dialling fake printers on this
 * machine's private LAN address (the Bridge dials RFC1918 space only). Skipped on a machine with no
 * private interface.
 */

const ip = privateLanIp();
let stateDir = '';
let bridge: Server;
let base = '';
let backup: LanIpPrinter;
let deadPort = 0;
let restoreLog: (() => void) | null = null;

async function post(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

before(async () => {
  restoreLog = setLogSink(() => undefined);
  stateDir = mkdtempSync(join(tmpdir(), 'hankha-server-failover-'));
  process.env.PRINT_BRIDGE_STATE_DIR = stateDir;
  process.env.PRINT_BRIDGE_SEND_TIMEOUT_MS = '2000';
  // The ephemeral fake printers below sit on ports the ad-hoc allowlist would refuse; the one test
  // that exercises the allowlist itself switches it back on.
  process.env.PRINT_BRIDGE_ALLOWED_PORTS = '*';
  resetRegistryCache();
  bridge = createBridgeServer();
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(bridge.address() as { port: number }).port}`;
  if (!ip) return;
  backup = await new LanIpPrinter(ip).start();
  // A port nobody listens on: the primary refuses at once.
  const probe = await new LanIpPrinter(ip).start();
  deadPort = probe.port;
  await probe.down();
  writeFileSync(join(stateDir, 'printers.json'), JSON.stringify({
    version: 1,
    printers: [
      { id: 'kitchen-backup', name: 'Kitchen backup', transport: 'network', type: 'receipt', language: 'escpos', enabled: true, address: ip, port: backup.port },
      { id: 'off', name: 'Off', transport: 'network', type: 'receipt', language: 'escpos', enabled: false, address: '192.168.77.77', port: 9100 },
    ],
  }));
  resetRegistryCache();
});

after(async () => {
  bridge.close();
  await backup?.down();
  delete process.env.PRINT_BRIDGE_STATE_DIR;
  delete process.env.PRINT_BRIDGE_SEND_TIMEOUT_MS;
  delete process.env.PRINT_BRIDGE_ALLOWED_PORTS;
  rmSync(stateDir, { recursive: true, force: true });
  restoreLog?.();
});

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('/health', () => {
  it('advertises fallback-v1', async () => {
    const json = (await (await fetch(`${base}/health`)).json()) as { features?: string[] };
    assert.deepEqual(json.features, ['fallback-v1']);
  });
});

describe('POST /print with a fallback', () => {
  it('primary refuses → printed on the backup inside the sync window, and the answer says so', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    const started = Date.now();
    const { status, json } = await post('/print', {
      ip, port: deadPort, payload_base64: b64('SYNC-FAILOVER'), job_id: 'sync-fo-1',
      fallback: [{ printer_id: 'kitchen-backup' }],
    });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.printed_on, 'backup');
    assert.equal(json.printer_id_used, 'kitchen-backup');
    assert.equal(json.target_used, `${ip}:${backup.port}`);
    assert.equal(json.failed_over, true);
    assert.equal(json.attempt_log.length, 2, 'ONE primary attempt on the sync route, then the backup');
    assert.equal(json.attempt_log[0].reason, 'connect-refused');
    assert.ok(Date.now() - started < 3_000);
    await backup.quiet(50);
    assert.equal(backup.count('SYNC-FAILOVER'), 1);

    // The same job id again: replayed, with printed_on, and nothing printed twice.
    const again = await post('/print', { ip, port: deadPort, payload_base64: b64('SYNC-FAILOVER'), job_id: 'sync-fo-1' });
    assert.equal(again.status, 200);
    assert.equal(again.json.deduplicated, true);
    assert.equal(again.json.printed_on, 'backup');
    await backup.quiet(50);
    assert.equal(backup.count('SYNC-FAILOVER'), 1);
  });

  it('both down → 502 with failed_over and the attempt log, well inside the 8 s window', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    const started = Date.now();
    const { status, json } = await post('/print', {
      ip, port: deadPort, payload_base64: b64('BOTH-DOWN'),
      fallback: [{ ip, port: deadPort + 1 === backup.port ? deadPort + 2 : deadPort + 1 }],
    });
    assert.equal(status, 502);
    assert.equal(json.ok, false);
    assert.equal(json.printed_certainty, 'none');
    assert.equal(json.failed_over, true);
    assert.equal(json.printed_on, undefined);
    assert.ok(json.attempt_log.length >= 2);
    assert.ok(Date.now() - started < 8_500);
  });

  it('a fallback that cannot be used is dropped: the answer is exactly what it was without one', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    const { status, json } = await post('/print', {
      ip, port: backup.port, payload_base64: b64('DROPPED-FB'),
      fallback: [{ printer_id: 'off' }, { ip: '8.8.8.8', port: 9100 }],
    });
    assert.equal(status, 200);
    assert.deepEqual(json, { ok: true });
  });

  it('an ad-hoc backup on a non-printer port is dropped like the primary would be refused', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    const stray = await new LanIpPrinter(ip).start();
    const body = {
      target: { ip, port: backup.port }, payload_base64: b64('ALLOWLIST'),
      fallback: [{ ip, port: stray.port }],
    };
    try {
      process.env.PRINT_BRIDGE_ALLOWED_PORTS = '9100';
      const restricted = await post('/jobs', { ...body, job_id: 'allowlist-restricted' });
      assert.equal(restricted.status, 202);
      assert.equal(restricted.json.job.targets.length, 1, 'the off-list backup is not a target');
      process.env.PRINT_BRIDGE_ALLOWED_PORTS = '*';
      const open = await post('/jobs', { ...body, job_id: 'allowlist-open' });
      assert.equal(open.status, 202);
      assert.equal(open.json.job.targets.length, 2, 'with the port allowed it is a target');
    } finally {
      process.env.PRINT_BRIDGE_ALLOWED_PORTS = '*';
      await stray.down();
    }
  });

  for (const [name, fallback] of [
    ['not an array', { printer_id: 'kitchen-backup' }],
    ['three entries', [{ printer_id: 'a' }, { printer_id: 'b' }, { printer_id: 'c' }]],
    ['an empty entry', [{}]],
  ] as const) {
    it(`a malformed fallback (${name}) is 400`, async () => {
      const { status, json } = await post('/print', { ip: '192.168.1.2', port: 9100, payload_base64: b64('x'), fallback });
      assert.equal(status, 400);
      assert.equal(json.reason, 'invalid-body');
    });
  }
});

describe('POST /jobs with a fallback', () => {
  it('202 with the failover view, then completed on the backup', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    // A primary this Bridge has never seen fail, or the known-down skip would start it on the backup.
    const probe = await new LanIpPrinter(ip).start();
    const freshDead = probe.port;
    await probe.down();
    const { status, json } = await post('/jobs', {
      job_id: 'durable-fo-1', target: { ip, port: freshDead }, payload_base64: b64('DURABLE-FAILOVER'),
      fallback: [{ printer_id: 'kitchen-backup' }],
    });
    assert.equal(status, 202);
    const view = json.job;
    assert.equal(view.target_index, 0);
    assert.equal(view.failed_over, false);
    assert.deepEqual(view.targets.map((x: { printer_id: string }) => x.printer_id), [`net:${ip}:${freshDead}`, 'kitchen-backup']);
    assert.ok(['queued', 'printing'].includes(view.phase));
    assert.ok(Array.isArray(view.attempt_log));

    const deadline = Date.now() + 6_000;
    let latest: any;
    while (Date.now() < deadline) {
      latest = (await (await fetch(`${base}/jobs/durable-fo-1`)).json()).job;
      if (latest.status === 'done' || latest.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(latest.status, 'done');
    assert.equal(latest.phase, 'completed');
    assert.equal(latest.printed_on, 'backup');
    assert.equal(latest.failed_over, true);
    assert.equal(latest.target_index, 1);
    assert.equal(latest.attempt_log.length, 3);
    assert.equal('payload_base64' in latest, false);

    // The next job to that primary skips it: it was seen refusing a moment ago.
    const next = await post('/jobs', {
      target: { ip, port: freshDead }, payload_base64: b64('SKIPPED'), fallback: [{ printer_id: 'kitchen-backup' }],
    });
    assert.equal(next.json.job.target_index, 1);
    assert.equal(next.json.job.phase, 'redirected');
    assert.equal(next.json.job.attempt_log[0].skipped, true);
    assert.equal('target_attempts' in latest, false);
  });

  it('a job without a fallback still describes itself as one target', async (t) => {
    if (!ip) return t.skip('no private LAN interface on this machine');
    const { status, json } = await post('/jobs', { target: { ip, port: backup.port }, payload_base64: b64('ONE-TARGET') });
    assert.equal(status, 202);
    assert.equal(json.job.targets.length, 1);
    assert.equal(json.job.target_index, 0);
    assert.equal(json.job.failed_over, false);
  });
});
