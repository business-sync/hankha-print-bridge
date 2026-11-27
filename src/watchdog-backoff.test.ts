import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';
import { fileBackoffStore } from './watchdog.js';

/*
 * Where the watchdog keeps its repair backoff between processes. The behaviour that uses it is
 * tested in watchdog.test.ts.
 */

let restoreLog: (() => void) | null = null;
let records: LogRecord[] = [];
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => restoreLog?.());

describe('fileBackoffStore', () => {
  const dirs: string[] = [];
  after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'hankha-wd-')); dirs.push(d); return d; };

  it('starts at zero when there is no file', () => {
    assert.equal(fileBackoffStore(join(scratch(), 'watchdog.json')).read(), 0);
  });

  it('keeps the step for the next process', () => {
    const path = join(scratch(), 'watchdog.json');
    fileBackoffStore(path).write(3);
    assert.equal(fileBackoffStore(path).read(), 3);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).step, 3);
  });

  it('reads garbage as zero rather than refusing to start', () => {
    const path = join(scratch(), 'watchdog.json');
    writeFileSync(path, '{not json');
    assert.equal(fileBackoffStore(path).read(), 0);
    writeFileSync(path, JSON.stringify({ step: 'many' }));
    assert.equal(fileBackoffStore(path).read(), 0);
  });

  it('creates the directory, and a write that fails is a log line, not a crash', () => {
    const dir = scratch();
    fileBackoffStore(join(dir, 'nested', 'watchdog.json')).write(1);
    assert.equal(existsSync(join(dir, 'nested', 'watchdog.json')), true);
    // A file where the directory must go.
    writeFileSync(join(dir, 'blocked'), 'x');
    assert.doesNotThrow(() => fileBackoffStore(join(dir, 'blocked', 'watchdog.json')).write(1));
    assert.ok(records.some((r) => r.event === 'relay.watchdog.backoff_save_failed'));
  });
});
