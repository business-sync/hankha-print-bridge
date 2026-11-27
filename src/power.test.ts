import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';
import { noteResume, onResume, RESUME_GAP_MS } from './power.js';

/*
 * A till that sleeps overnight. The log of 2026-11-27 opened with "the event loop was blocked for
 * 43584783ms"; it is a resume, and the relay and the printers are asked again at once.
 */

let records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => restoreLog?.());

describe('power.resume', () => {
  it('says the computer was asleep, and tells every listener — one failing listener does not stop the rest', () => {
    const calls: string[] = [];
    const offA = onResume(() => calls.push('a'));
    const offB = onResume(() => {
      throw new Error('boom');
    });
    const offC = onResume(() => calls.push('c'));
    noteResume(43_584_783);
    offA();
    offB();
    offC();
    assert.deepEqual(calls, ['a', 'c']);
    const line = records.find((r) => r.event === 'power.resume');
    assert.equal(line?.fields.slept_ms, 43_584_783);
    assert.ok(records.some((r) => r.event === 'power.resume_handler_failed'));
  });

  it('treats only a gap of a minute or more as sleep', () => {
    assert.equal(RESUME_GAP_MS, 60_000);
  });
});
