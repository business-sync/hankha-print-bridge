import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';
import { beginRun, classifyPrevious, endRun, resetRunState } from './run-state.js';

/*
 * A bridge that is killed writes nothing on the way out. The next start says what happened.
 */

let records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => {
  restoreLog?.();
  resetRunState();
});

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'hankha-run-'));
  dirs.push(d);
  return join(d, 'run.json');
};

describe('classifyPrevious', () => {
  const boot = Date.parse('2026-11-27T03:00:00Z');
  const rec = { pid: 7, version: '1.15.1', started_at: '2026-11-27T03:10:00Z', last_alive_at: '2026-11-27T05:12:00Z' };

  it('a first run has nothing to say', () => {
    assert.equal(classifyPrevious(null, boot).ended, 'first_run');
  });

  it('an unfinished record touched after this boot was killed or crashed', () => {
    const p = classifyPrevious(rec, boot);
    assert.equal(p.ended, 'killed_or_crashed');
    assert.equal(p.uptime_s, 2 * 3600 + 120);
  });

  it('an unfinished record last touched before this boot went down with the computer', () => {
    assert.equal(classifyPrevious(rec, Date.parse('2026-11-27T06:00:00Z')).ended, 'reboot_or_power_loss');
  });

  it('a finished record says which deliberate stop it was', () => {
    const end = { ended_at: '2026-11-27T05:12:39Z' };
    assert.equal(classifyPrevious({ ...rec, ...end, end_reason: 'SIGTERM', exit_code: 0 }, boot).ended, 'clean');
    assert.equal(classifyPrevious({ ...rec, ...end, end_reason: 'watchdog: relay stuck for 1200s', exit_code: 75 }, boot).ended, 'watchdog');
    assert.equal(classifyPrevious({ ...rec, ...end, end_reason: 'service-request', exit_code: 75 }, boot).ended, 'restart_requested');
  });
});

describe('beginRun / endRun', () => {
  it('records a start, then the reason for a deliberate end, and the next start reads it', () => {
    const path = scratch();
    beginRun(path);
    endRun('SIGTERM', 0);
    resetRunState();
    const next = beginRun(path);
    assert.equal(next.previous_run.ended, 'clean');
    assert.equal(next.counters.starts, 2);
    assert.equal(next.counters.unexpected_ends, 0);
    assert.equal(records.filter((r) => r.event === 'app.previous_run').at(-1)?.fields.ended, 'clean');
  });

  it('a run that never ended is reported as killed, and counted', () => {
    const path = scratch();
    beginRun(path);
    resetRunState(); // the process was killed: no endRun
    const next = beginRun(path);
    assert.equal(next.previous_run.ended, 'killed_or_crashed');
    assert.equal(next.counters.unexpected_ends, 1);
    const line = records.filter((r) => r.event === 'app.previous_run').at(-1);
    assert.equal(line?.level, 'warn');
  });

  it('a damaged file starts fresh instead of refusing to start', () => {
    const path = scratch();
    writeFileSync(path, '{nope');
    const s = beginRun(path);
    assert.equal(s.previous_run.ended, 'first_run');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).counters.starts, 1);
  });

  it('endRun is once only — the exit handler after a graceful stop does not overwrite the reason', () => {
    const path = scratch();
    beginRun(path);
    endRun('watchdog: relay stuck for 1200s', 75);
    endRun('exit 75', 75);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).current.end_reason, 'watchdog: relay stuck for 1200s');
  });
});
