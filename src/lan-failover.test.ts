import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sendToPrinter, type PrintOutcome } from './lan.js';
import { type LogRecord, setLogSink } from './log.js';
import type { PrinterRecord } from './registry.js';
import { jobBody, KITCHEN_PRINTER, LanHarness, RECEIPT_PRINTER, TestTerminal } from './test-support/lan-harness.js';

/*
 * `fallback_printer_ids` on the LAN API (KITCHEN_FAILOVER_CONTRACT.md §4.3): validated at submit,
 * a width mismatch dropped rather than refused, and the outcome — which printer took it — reported
 * by the status endpoint and replayed to a second terminal resending the same key.
 *
 * The primary ('receipt') refuses every connection; the backup goes to the harness's fake printer.
 */

const records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;

const BACKUP: PrinterRecord = {
  id: 'receipt-backup', name: 'Receipt backup', transport: 'network', type: 'receipt', language: 'escpos', enabled: true,
  address: '192.168.1.60', port: 9100, dots_per_line: 576,
};
const OFF: PrinterRecord = { ...BACKUP, id: 'receipt-off', address: '192.168.1.61', enabled: false };

let h: LanHarness;
const sentTo: string[] = [];
let keepAlive: NodeJS.Timeout;

before(async () => {
  restoreLog = setLogSink((r) => records.push(r));
  keepAlive = setInterval(() => undefined, 1_000);
  h = await LanHarness.start({
    printers: [RECEIPT_PRINTER, KITCHEN_PRINTER, BACKUP, OFF],
    queue: {
      send: async (printer: PrinterRecord, bytes: Buffer, timeoutMs: number): Promise<PrintOutcome> => {
        sentTo.push(printer.id);
        if (printer.id === 'receipt') {
          return { ok: false, reason: 'connect-refused', printed_certainty: 'none', detail: 'ECONNREFUSED', duration_ms: 1 };
        }
        return sendToPrinter('127.0.0.1', h.printer.port, bytes, timeoutMs, 1_000);
      },
    },
  });
});
after(async () => {
  clearInterval(keepAlive);
  await h.stop();
  restoreLog?.();
});

describe('LAN fallback_printer_ids', () => {
  it('prints on the backup when the primary refuses, and says so in the status', async () => {
    const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0001', 'LAN-FAILOVER', { fallback_printer_ids: ['receipt-backup'] }));
    assert.equal(res.status, 202);
    assert.ok(res.json.ack, 'the signed ack is still there');
    await h.idle(8_000);
    assert.equal(h.printer.count('LAN-FAILOVER'), 1);

    const status = await h.terminal.call('POST', '/lan/v1/jobs/status', { keys: ['lan-fo-0001'] });
    assert.equal(status.status, 200);
    const entry = status.json.jobs[0];
    assert.equal(entry.state, 'bytes_written');
    assert.equal(entry.printed_on, 'backup');
    assert.equal(entry.printer_id_used, 'receipt-backup');
    assert.equal(entry.failed_over, true);
  });

  it('a second terminal resending the key is answered — nothing prints twice', async () => {
    const other = new TestTerminal(() => h.base);
    other.ticket = h.ticketFor(other, { terminal_id: 'term-2' });
    const res = await other.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0001', 'LAN-FAILOVER'));
    assert.equal(res.status, 202);
    assert.equal(res.json.deduplicated, true);
    await h.idle();
    assert.equal(h.printer.count('LAN-FAILOVER'), 1);
    const status = await other.call('POST', '/lan/v1/jobs/status', { keys: ['lan-fo-0001'] });
    assert.equal(status.json.jobs[0].printed_on, 'backup');
  });

  it('a job without fallback_printer_ids reports no failover fields', async () => {
    const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0002', 'NO-BACKUP', { printer_id: 'receipt-backup' }));
    assert.equal(res.status, 202);
    await h.idle();
    const status = await h.terminal.call('POST', '/lan/v1/jobs/status', { keys: ['lan-fo-0002'] });
    const entry = status.json.jobs[0];
    assert.equal(entry.state, 'bytes_written');
    assert.deepEqual(Object.keys(entry).sort(), ['certainty', 'dedupe_key', 'settled_at', 'state']);
  });

  it('an unknown fallback id is 422 unknown_fallback_printer, and nothing is queued', async () => {
    const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0003', 'UNKNOWN-FB', { fallback_printer_ids: ['nope'] }));
    assert.equal(res.status, 422);
    assert.equal(res.json.reason, 'unknown_fallback_printer');
    assert.equal(res.json.error, 'unknown_fallback_printer', 'the contract spells it `error`, every other LAN refusal `reason`: both');
    assert.equal(h.queue.isKnown('lan-fo-0003'), false);
  });

  it('a disabled fallback is 422 unknown_fallback_printer', async () => {
    const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0004', 'OFF-FB', { fallback_printer_ids: ['receipt-off'] }));
    assert.equal(res.status, 422);
    assert.equal(res.json.reason, 'unknown_fallback_printer');
  });

  it('a fallback of another width is dropped with a log line, not refused', async () => {
    const from = records.length;
    const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0005', 'WIDTH-FB', {
      printer_id: 'receipt-backup', fallback_printer_ids: ['kitchen'],
    }));
    assert.equal(res.status, 202);
    await h.idle();
    const job = h.queue.get('lan-fo-0005');
    assert.equal(job?.targets, undefined, 'single-target: the 384-dot kitchen printer is no backup for a 576-dot slip');
    assert.ok(records.slice(from).some((r) => r.event === 'jobs.fallback_dropped' && r.fields.route === 'lan'));
  });

  for (const [name, value] of [
    ['not an array', 'receipt-backup'],
    ['three ids', ['a', 'b', 'c']],
    ['a non-string id', [42]],
  ] as const) {
    it(`a malformed fallback_printer_ids (${name}) is 400 invalid_body`, async () => {
      const res = await h.terminal.call('POST', '/lan/v1/jobs', jobBody('lan-fo-0006', 'BAD-FB', { fallback_printer_ids: value }));
      assert.equal(res.status, 400);
      assert.equal(res.json.reason, 'invalid_body');
    });
  }
});
