import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';

/*
 * The one answer to "is this bridge all right", read by the POS (/health) and the cloud (the
 * heartbeat). Before 1.15.1 /health said `ok: true` for a bridge whose printers were unplugged
 * and whose cloud link had been down for an hour.
 *
 * Own file: reads module-global state (relay status, registry, print outcomes).
 */
const dir = mkdtempSync(join(tmpdir(), 'hankha-health-'));
process.env.PRINT_BRIDGE_STATE_DIR = dir;
writeFileSync(
  join(dir, 'printers.json'),
  JSON.stringify({
    printers: [
      { id: 'bill', transport: 'network', type: 'receipt', language: 'escpos', address: '10.0.0.5', port: 9100, enabled: true },
      { id: 'kitchen', transport: 'network', type: 'receipt', language: 'escpos', address: '10.0.0.6', port: 9100, enabled: true },
      { id: 'old', transport: 'network', type: 'receipt', language: 'escpos', address: '10.0.0.7', port: 9100, enabled: false },
    ],
  })
);

let records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => restoreLog?.());

describe('bridgeHealth', () => {
  it('is healthy with nothing to complain about, and says who supervises it', async () => {
    const { bridgeHealth, registerHealthSources, supervisedBy } = await import('./bridge-health.js');
    registerHealthSources({ reach: () => ({ reachable: true, last_ok_at: null, checked_at: null }) });
    const h = bridgeHealth();
    assert.equal(h.state, 'healthy', 'an unpaired bridge with answering printers is healthy');
    assert.deepEqual(h.printers_reachable, { checked: 2, down: [] }, 'a disabled printer is not counted');
    assert.equal(supervisedBy({ PRINT_BRIDGE_SUPERVISED: 'self', PRINT_BRIDGE_MANAGED: 'scheduled-task' }), 'self');
    assert.equal(supervisedBy({ PRINT_BRIDGE_MANAGED: 'launchd-daemon' }), 'launchd-daemon');
    assert.equal(supervisedBy({}), null);
  });

  it('is degraded when a configured network printer is not answering, and names it', async () => {
    const { bridgeHealth, registerHealthSources } = await import('./bridge-health.js');
    registerHealthSources({
      reach: (id) => ({ reachable: id !== 'kitchen', last_ok_at: null, checked_at: null }),
    });
    const h = bridgeHealth();
    assert.equal(h.state, 'degraded');
    assert.deepEqual(h.printers_reachable.down, ['kitchen']);
  });

  it('reports the last print and the last failure', async () => {
    const { bridgeHealth } = await import('./bridge-health.js');
    const { noteJobOutcome } = await import('./print-outcomes.js');
    noteJobOutcome({ job_id: 'a', status: 'done', printer: { id: 'bill' }, result: { ok: true } }, new Date('2026-11-27T05:00:00Z'));
    noteJobOutcome(
      { job_id: 'b', status: 'failed', printer: { id: 'kitchen' }, result: { ok: false, reason: 'connect-timeout', printed_certainty: 'none' } },
      new Date('2026-11-27T05:01:00Z')
    );
    const h = bridgeHealth();
    assert.equal(h.last_print_ok_at, '2026-11-27T05:00:00.000Z');
    assert.equal(h.last_print_error_at, '2026-11-27T05:01:00.000Z');
  });

  it('is recovering while the watchdog repairs a cloud link that is down, cloud_offline before that', async () => {
    const { bridgeHealth, registerHealthSources } = await import('./bridge-health.js');
    const { loadState, saveState } = await import('./identity.js');
    const relay = await import('./relay.js');
    // Enrolled against an address that refuses at once: the loop marks itself down.
    process.env.PRINT_BRIDGE_RELAY_URL = 'http://127.0.0.1:9';
    process.env.PRINT_BRIDGE_RELAY_TRANSPORT = 'poll';
    saveState({ ...loadState(), bridge_id: '24', token: 'health-secret' });
    registerHealthSources({ reach: () => ({ reachable: true, last_ok_at: null, checked_at: null }) });
    relay.startRelay();
    const until = Date.now() + 5000;
    while (relay.relayStatus().connected || relay.relayDiagnostics().down_ms === null) {
      if (Date.now() > until) throw new Error('relay never marked itself down');
      await new Promise((r) => setTimeout(r, 20));
    }
    let phase: 'watching' | 'soft_reset' = 'watching';
    registerHealthSources({
      watchdog: () => ({ phase, down_ms: 1, attempts: 0, last_action: null, last_action_at: null, last_result: null, backoff_step: 0 }),
    });
    assert.equal(bridgeHealth().state, 'cloud_offline');
    phase = 'soft_reset';
    const h = bridgeHealth();
    assert.equal(h.state, 'recovering');
    assert.equal(h.relay.enrolled, true);
    assert.equal(h.relay.connected, false);
    assert.equal(h.relay.recovery?.phase, 'soft_reset');
    assert.ok(h.last_error?.message);
    assert.equal(JSON.stringify(h).includes('health-secret'), false);
    setTimeout(() => process.exit(0), 50).unref();
  });
});
