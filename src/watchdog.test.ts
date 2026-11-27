import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';
import { type BackoffStore, createWatchdog, softResetGraceMs, watchdogLimitMs, type WatchdogProbe } from './watchdog.js';

/*
 * The watchdog that used to exit the bridge after 15 minutes without the cloud — and on Windows
 * nothing started it again (venue log, 2026-11-27 12:12:39). It now repairs in place, and only
 * asks for a restart when a fresh process proves the cloud is reachable and this one is stuck.
 */

const MIN = 60_000;
const TICK = 30_000;
const down: WatchdogProbe = { enrolled: true, running: true, connected: false, rejected: false };

let records: LogRecord[] = [];
let restoreLog: (() => void) | null = null;
beforeEach(() => {
  records = [];
  restoreLog = setLogSink((r) => records.push(r));
});
afterEach(() => restoreLog?.());

const events = (name: string) => records.filter((r) => r.event === name);
const flush = () => new Promise<void>((r) => setImmediate(r));

function memoryStore(initial = 0): BackoffStore & { step: number; writes: number[] } {
  const store = {
    step: initial,
    writes: [] as number[],
    read: () => store.step,
    write: (s: number) => {
      store.step = s;
      store.writes.push(s);
    },
  };
  return store;
}

function rig(opts: {
  limitMs?: number;
  supervised?: boolean;
  reachable?: boolean | (() => boolean);
  inUse?: () => boolean;
  maxDeferMs?: number;
  store?: BackoffStore;
  stableMs?: number;
  graceMs?: number;
} = {}) {
  let t = 0;
  let probe = { ...down };
  const softResets: string[] = [];
  const restarts: string[] = [];
  const probes: number[] = [];
  const w = createWatchdog({
    probe: () => probe,
    limitMs: opts.limitMs ?? 15 * MIN,
    now: () => t,
    intervalMs: TICK,
    softReset: (r) => softResets.push(r),
    probeFresh: async () => {
      probes.push(t);
      const r = opts.reachable ?? false;
      return typeof r === 'function' ? r() : r;
    },
    restart: opts.supervised === false ? undefined : (r) => restarts.push(r),
    inUse: opts.inUse,
    maxDeferMs: opts.maxDeferMs,
    backoff: opts.store,
    stableMs: opts.stableMs,
    softResetGraceMs: opts.graceMs ?? 2 * MIN,
  });
  /** Advance the clock tick by tick, as the real interval would. */
  const run = async (ms: number) => {
    const end = t + ms;
    while (t < end) {
      t = Math.min(end, t + TICK);
      w.tick();
      await flush();
    }
  };
  return {
    w, softResets, restarts, probes,
    now: () => t,
    jump: (ms: number) => { t += ms; },
    run,
    set: (p: Partial<WatchdogProbe>) => { probe = { ...probe, ...p }; },
  };
}

describe('watchdog: the bridge stays up', () => {
  it('stays quiet through six hours of healthy idle', async () => {
    const r = rig();
    r.set({ connected: true });
    await r.run(6 * 60 * MIN);
    assert.deepEqual([r.softResets, r.restarts, r.probes], [[], [], []]);
    r.w.stop();
  });

  it('never exits for an internet outage, however long — it repairs in place and checks with a fresh process', async () => {
    const r = rig({ reachable: false, supervised: true });
    r.w.tick();
    await r.run(15 * MIN - TICK);
    assert.equal(r.softResets.length, 0, 'nothing before the limit');
    await r.run(TICK);
    assert.equal(r.softResets.length, 1, 'a fresh relay loop at the limit');
    await r.run(2 * MIN);
    assert.equal(r.probes.length, 1, 'a fresh process is asked after the grace period');
    assert.equal(events('relay.watchdog.network_down').length, 1);
    // Twelve more hours of no internet.
    await r.run(12 * 60 * MIN);
    assert.deepEqual(r.restarts, [], 'an outage is never a reason to exit');
    assert.ok(r.softResets.length >= 2, 'it keeps trying in place');
    assert.equal(r.w.state().phase === 'network_down' || r.w.state().phase === 'soft_reset' || r.w.state().phase === 'probing', true);
    r.w.stop();
  });

  it('replays 2026-11-27: a 15-minute cloud outage with local printing busy leaves the process running', async () => {
    let busy = true;
    const r = rig({ reachable: false, supervised: false, inUse: () => busy });
    r.w.tick();
    await r.run(15 * MIN + 10_000);
    busy = false;
    await r.run(10 * MIN);
    assert.deepEqual(r.restarts, []);
    assert.equal(events('relay.watchdog.restart').length, 0);
    assert.equal(events('relay.watchdog.soft_reset').length, 1);
    r.w.stop();
  });

  it('restarts through the supervisor only when a fresh process reaches the cloud and this one cannot', async () => {
    const store = memoryStore();
    const r = rig({ reachable: true, supervised: true, store });
    r.w.tick();
    await r.run(15 * MIN + 2 * MIN + TICK);
    assert.equal(r.softResets.length, 1, 'tried in place first');
    assert.equal(r.probes.length, 1);
    assert.equal(r.restarts.length, 1, 'then one restart');
    assert.equal(events('relay.watchdog.stuck').length, 1);
    assert.equal(store.writes.at(-1), 1, 'step saved before the exit, so the next process backs off');
    r.w.stop();
  });

  it('without a supervisor it never asks to exit, even when stuck', async () => {
    const r = rig({ reachable: true, supervised: false });
    r.w.tick();
    await r.run(3 * 60 * MIN);
    assert.deepEqual(r.restarts, []);
    assert.ok(events('relay.watchdog.no_supervisor').length >= 1);
    assert.ok(r.softResets.length >= 2);
    r.w.stop();
  });

  it('a soft reset that works ends the outage — no probe, no restart', async () => {
    const r = rig({ reachable: true, supervised: true });
    r.w.tick();
    await r.run(15 * MIN);
    assert.equal(r.softResets.length, 1);
    r.set({ connected: true });
    await r.run(10 * MIN);
    assert.deepEqual([r.probes, r.restarts], [[], []]);
    assert.equal(r.w.state().phase, 'ok');
    assert.equal(r.w.state().last_result, 'recovered');
    r.w.stop();
  });

  it('ignores a probe answer that arrives after the relay came back', async () => {
    let resolveProbe!: (v: boolean) => void;
    const restarts: string[] = [];
    let t = 0;
    let probe = { ...down };
    const w = createWatchdog({
      probe: () => probe, limitMs: MIN, now: () => t, intervalMs: TICK, softResetGraceMs: MIN,
      softReset: () => undefined,
      probeFresh: () => new Promise<boolean>((r) => { resolveProbe = r; }),
      restart: (r) => restarts.push(r),
    });
    w.tick();
    for (let i = 0; i < 6; i += 1) { t += TICK; w.tick(); }
    assert.equal(events('relay.watchdog.probe').length, 1);
    probe = { ...probe, connected: true };
    t += TICK; w.tick();
    resolveProbe(true);
    await flush();
    assert.deepEqual(restarts, []);
    w.stop();
  });
});

describe('watchdog: what counts as down', () => {
  it('does not count time asleep — a till that slept 12 hours is not 12 hours into an outage', async () => {
    const r = rig({ reachable: true, supervised: true });
    r.w.tick();
    await r.run(5 * MIN);
    r.jump(12 * 60 * MIN); // the machine sleeps
    r.w.tick();
    await r.run(5 * MIN);
    assert.deepEqual(r.softResets, [], 'only ~10 awake minutes have passed');
    assert.ok(r.w.state().down_ms <= 11 * MIN);
    r.w.stop();
  });

  it('treats a stale "connected" link as down', async () => {
    const r = rig();
    r.set({ connected: true, stale: true });
    r.w.tick();
    await r.run(15 * MIN);
    assert.equal(r.softResets.length, 1);
    r.w.stop();
  });

  it('starts a relay loop that has ended — before 1.15.1 nothing did', async () => {
    const r = rig();
    r.set({ running: false });
    r.w.tick();
    await r.run(TICK);
    assert.deepEqual(r.softResets, ['loop not running']);
    assert.equal(events('relay.watchdog.loop_restart').length, 1);
    r.w.stop();
  });

  it('does nothing while a human must re-pair, while not enrolled, or when disabled', async () => {
    for (const p of [{ rejected: true }, { enrolled: false, running: false }, { enrolled: false }] as Partial<WatchdogProbe>[]) {
      const r = rig({ reachable: true });
      r.set(p);
      r.w.tick();
      await r.run(60 * MIN);
      assert.deepEqual([r.softResets, r.restarts], [[], []], JSON.stringify(p));
      r.w.stop();
    }
    const off = rig({ limitMs: 0, reachable: true });
    off.w.tick();
    await off.run(60 * MIN);
    assert.deepEqual([off.softResets, off.restarts], [[], []]);
    off.w.stop();
  });

  it('intermittent blips never add up', async () => {
    const r = rig();
    for (let i = 0; i < 20; i += 1) {
      r.set({ connected: false });
      await r.run(5 * MIN);
      r.set({ connected: true });
      await r.run(TICK);
    }
    assert.deepEqual(r.softResets, []);
    r.w.stop();
  });
});

describe('watchdog: waiting for a quiet moment', () => {
  it('a due restart waits while jobs are printing, then goes once it is quiet', async () => {
    let busy = true;
    const r = rig({ reachable: true, inUse: () => busy });
    r.w.tick();
    await r.run(20 * MIN);
    assert.deepEqual(r.restarts, []);
    assert.equal(events('relay.watchdog.deferred').length, 1, 'said once');
    busy = false;
    await r.run(TICK);
    assert.equal(r.restarts.length, 1);
    r.w.stop();
  });

  it('a wedge cannot hide behind traffic forever', async () => {
    const r = rig({ reachable: true, inUse: () => true, maxDeferMs: 30 * MIN });
    r.w.tick();
    await r.run(17 * MIN + 31 * MIN);
    assert.equal(r.restarts.length, 1);
    r.w.stop();
  });
});

describe('watchdog: backoff', () => {
  it('each cycle that did not help doubles the wait, up to six hours', async () => {
    const store = memoryStore();
    const r = rig({ reachable: false, store });
    r.w.tick();
    await r.run(24 * 60 * MIN);
    const resets = events('relay.watchdog.soft_reset').map((x) => x.fields.down_ms as number);
    const gaps = resets.slice(1).map((v, i) => v - (resets[i] ?? 0));
    assert.ok(gaps.length >= 3);
    for (let i = 1; i < gaps.length; i += 1) assert.ok((gaps[i] ?? 0) >= (gaps[i - 1] ?? 0), 'never shrinks');
    assert.ok(Math.max(...gaps) <= 6 * 60 * MIN + 3 * MIN, 'capped near six hours');
    r.w.stop();
  });

  it('a limit the operator set above six hours is respected', async () => {
    const r = rig({ limitMs: 8 * 60 * MIN });
    r.w.tick();
    await r.run(8 * 60 * MIN - TICK);
    assert.deepEqual(r.softResets, []);
    await r.run(TICK);
    assert.equal(r.softResets.length, 1);
    r.w.stop();
  });

  it('forgets the history only after the relay has stayed connected for a while', async () => {
    const store = memoryStore(3);
    const r = rig({ store, stableMs: 10 * MIN });
    r.set({ connected: true });
    r.w.tick();
    await r.run(9 * MIN);
    assert.equal(store.step, 3);
    await r.run(2 * MIN);
    assert.equal(store.step, 0);
    r.w.stop();
  });

  it('a restarted process starts from the saved step', async () => {
    const r = rig({ store: memoryStore(2) });
    r.w.tick();
    await r.run(15 * MIN * 4 - TICK);
    assert.deepEqual(r.softResets, [], 'limit is 15 min × 2²');
    await r.run(TICK);
    assert.equal(r.softResets.length, 1);
    r.w.stop();
  });
});

describe('watchdog: logging and state', () => {
  it('says when the clock starts and when the outage ends', async () => {
    const r = rig();
    r.w.tick();
    await r.run(TICK);
    assert.equal(events('relay.watchdog.armed').length, 1, 'armed once per outage');
    await r.run(TICK);
    r.set({ connected: true });
    await r.run(TICK);
    const cleared = events('relay.watchdog.cleared')[0];
    assert.equal(cleared?.fields.down_ms, 2 * TICK);
    assert.equal(cleared?.fields.because, 'connected');
    r.w.stop();
  });

  it('reports its phase for /health', async () => {
    const r = rig({ reachable: false });
    assert.equal(r.w.state().phase, 'ok');
    r.w.tick();
    await r.run(TICK);
    assert.equal(r.w.state().phase, 'watching');
    await r.run(15 * MIN);
    assert.equal(r.w.state().last_action, 'soft_reset');
    await r.run(3 * MIN);
    assert.equal(r.w.state().last_result, 'network_down');
    r.w.stop();
  });

  it('parses its settings from the environment', () => {
    assert.equal(watchdogLimitMs({}), 900_000);
    assert.equal(watchdogLimitMs({ PRINT_BRIDGE_WATCHDOG_MINUTES: '0' }), 0);
    assert.equal(watchdogLimitMs({ PRINT_BRIDGE_WATCHDOG_MINUTES: '2' }), 120_000);
    assert.equal(watchdogLimitMs({ PRINT_BRIDGE_WATCHDOG_MINUTES: 'x' }), 900_000);
    assert.equal(softResetGraceMs({}), 120_000);
    assert.equal(softResetGraceMs({ PRINT_BRIDGE_WATCHDOG_GRACE_S: '5' }), 5_000);
  });
});
