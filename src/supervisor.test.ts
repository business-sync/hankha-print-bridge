import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';
import {
  type ChildHandle,
  createSupervisor,
  EXIT_ALREADY_RUNNING,
  EXIT_CONFIG,
  EXIT_OK,
  EXIT_RESTART,
  healthHost,
  openLogFile,
} from './supervisor.js';

/*
 * The process manager inside the exe. On the venue till of 2026-11-27 nothing restarted the
 * bridge after it exited; these pin that the supervisor does, how fast, and when it must not.
 */

let records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => restoreLog?.());
const events = (name: string) => records.filter((r) => r.event === name);

/** A child whose exit the test decides. */
function fakeChildren(script: Array<{ code: number | null; signal?: string | null; afterMs?: number } | 'hang'>) {
  const started: number[] = [];
  const kills: number[] = [];
  let n = 0;
  let clock = 0;
  const startChild = (): ChildHandle => {
    const i = n++;
    started.push(clock);
    const step = script[i] ?? 'hang';
    let killResolve: ((v: { code: number | null; signal: string | null }) => void) | null = null;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      killResolve = resolve;
      if (step !== 'hang') {
        setImmediate(() => {
          clock += step.afterMs ?? 1000;
          resolve({ code: step.code, signal: step.signal ?? null });
        });
      }
    });
    return {
      pid: 1000 + i,
      exited,
      kill: () => {
        kills.push(i);
        killResolve?.({ code: null, signal: 'SIGTERM' });
      },
    };
  };
  return { startChild, started, kills, now: () => clock, advance: (ms: number) => { clock += ms; } };
}

function sup(children: ReturnType<typeof fakeChildren>, opts: { answering?: () => boolean } = {}) {
  const sleeps: number[] = [];
  const s = createSupervisor({
    startChild: children.startChild,
    bridgeAnswering: async () => opts.answering?.() ?? false,
    sleep: async (ms) => {
      sleeps.push(ms);
      children.advance(ms);
      await new Promise((r) => setImmediate(r));
    },
    now: children.now,
    healthPollMs: 0,
  });
  return { s, sleeps };
}

describe('supervisor', () => {
  it('starts the bridge again after a crash or a kill, with a growing backoff', async () => {
    const c = fakeChildren([{ code: 1 }, { code: null, signal: 'SIGKILL' }, { code: 1 }, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c);
    assert.equal(await s.run(), EXIT_OK);
    assert.equal(c.started.length, 4, 'started again after each unexpected end');
    assert.deepEqual(sleeps, [1000, 2000, 4000]);
    const exits = events('supervisor.child_exit');
    assert.deepEqual(exits.map((e) => e.fields.action), ['crashed', 'killed', 'crashed', 'stop']);
  });

  it('a restart the bridge asked for (exit 75) is immediate and does not grow the backoff', async () => {
    const c = fakeChildren([{ code: EXIT_RESTART }, { code: EXIT_RESTART }, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c);
    await s.run();
    assert.equal(c.started.length, 3);
    assert.deepEqual(sleeps, [250, 250]);
  });

  it('a deliberate stop (exit 0) ends the supervisor too — uninstall and Stop must stick', async () => {
    const c = fakeChildren([{ code: EXIT_OK }]);
    const { s } = sup(c);
    assert.equal(await s.run(), EXIT_OK);
    assert.equal(c.started.length, 1);
  });

  it('never gives up: a bridge that keeps crashing is retried at most once a minute, and the loop is reported', async () => {
    const script = Array.from({ length: 12 }, () => ({ code: 1, afterMs: 100 }));
    const c = fakeChildren([...script, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c);
    await s.run();
    assert.equal(c.started.length, 13);
    assert.ok(Math.max(...sleeps) <= 60_000);
    assert.equal(sleeps.at(-1), 60_000);
    assert.ok(events('supervisor.crash_loop').length >= 1);
  });

  it('a long healthy run resets the backoff', async () => {
    const c = fakeChildren([{ code: 1 }, { code: 1 }, { code: 1, afterMs: 6 * 60_000 }, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c);
    await s.run();
    assert.deepEqual(sleeps, [1000, 2000, 1000]);
  });

  it('stands by while another Print Bridge holds the port, and takes over when it goes', async () => {
    let otherUp = true;
    let polls = 0;
    const c = fakeChildren([{ code: EXIT_ALREADY_RUNNING }, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c, {
      answering: () => {
        polls += 1;
        if (polls >= 3) otherUp = false;
        return otherUp;
      },
    });
    await s.run();
    assert.equal(c.started.length, 2, 'took over once the other copy stopped answering');
    assert.deepEqual(sleeps, [30_000, 30_000, 30_000]);
    assert.equal(events('supervisor.standby').length, 1);
    assert.equal(events('supervisor.takeover').length, 1);
  });

  it('retries a configuration error slowly rather than spinning', async () => {
    const c = fakeChildren([{ code: EXIT_CONFIG }, { code: EXIT_OK }]);
    const { s, sleeps } = sup(c);
    await s.run();
    assert.deepEqual(sleeps, [60_000]);
  });

  it('stop() ends the child and the supervisor', async () => {
    const c = fakeChildren(['hang']);
    const { s } = sup(c);
    const done = s.run();
    await new Promise((r) => setImmediate(r));
    s.stop();
    assert.equal(await done, EXIT_OK);
    assert.deepEqual(c.kills, [0]);
  });

  it('replaces a child that stops answering /health (a hung event loop cannot notice that itself)', async () => {
    const c = fakeChildren(['hang', { code: EXIT_OK }]);
    let clock = 0;
    const s = createSupervisor({
      startChild: c.startChild,
      bridgeAnswering: async () => false,
      sleep: async (ms) => {
        clock += ms;
        await new Promise((r) => setImmediate(r));
      },
      now: () => clock,
      healthPollMs: 30_000,
      healthMisses: 3,
      startGraceMs: 60_000,
    });
    assert.equal(await s.run(), EXIT_OK);
    assert.deepEqual(c.kills, [0], 'the hung child was killed');
    assert.equal(c.started.length, 2, 'and replaced');
    assert.equal(events('supervisor.child_unresponsive').length, 1);
  });
});

describe('supervisor helpers', () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('checks the local bridge on loopback unless it is bound to one address', () => {
    assert.equal(healthHost(undefined), '127.0.0.1');
    assert.equal(healthHost('0.0.0.0'), '127.0.0.1');
    assert.equal(healthHost('127.0.0.1'), '127.0.0.1');
    assert.equal(healthHost('192.168.1.5'), '192.168.1.5');
  });

  it('rotates bridge.log while running, keeping one previous file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hankha-sup-'));
    dirs.push(dir);
    const path = join(dir, 'logs', 'bridge.log');
    const file = openLogFile(path, 100);
    for (let i = 0; i < 10; i += 1) file.write(`line ${i} ${'x'.repeat(20)}\n`);
    file.close();
    assert.equal(existsSync(`${path}.1`), true);
    assert.ok(readFileSync(path, 'utf8').length <= 100);
    assert.match(readFileSync(`${path}.1`, 'utf8'), /line \d/);
  });
});
