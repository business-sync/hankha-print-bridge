import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileDurable } from './durable-fs.js';
import { log } from './log.js';
import { markTick } from './ticks.js';

/**
 * Keeps the cloud link alive without ever taking local printing down for it.
 *
 * Until 1.15.1 this module EXITED the process after 15 minutes without the cloud, trusting the
 * service manager to start it again. Two things were wrong with that, and a venue log from
 * 2026-11-27 shows both:
 *
 *  - "The cloud is unreachable" is what an ordinary internet outage looks like. The till's own
 *    `/print` keeps working through one — that venue printed 17 tickets during the outage — and
 *    the exit took that down too.
 *  - Windows did not start it again. Task Scheduler's restart-on-failure never fired for any of
 *    the 13 exits in that log, and the 5-minute repeat only arms at a real boot. The bridge was
 *    gone until someone noticed, once for almost two hours.
 *
 * So the watchdog now repairs in place, in this order, and the process stays up through all of it:
 *
 *  1. `soft_reset` — throw away the relay loop and start a fresh one (new sockets, new backoff,
 *     socket fallback forgotten). Cures a wedged loop and a stale "connected" alike.
 *  2. `probe` — if the fresh loop is still down after a grace period, ask a brand-new process
 *     (`--probe-relay`) to reach the cloud. It has its own DNS cache, TLS store and sockets.
 *     - It cannot reach it either → `network_down`: it is the venue's internet, nothing in this
 *       process is broken, keep going and check again later (with backoff).
 *     - It CAN, while this process still cannot → `stuck`: something inside this process is
 *       wedged (the October TLS-store race was one), and only a restart helps. That restart is
 *       requested from a supervisor that is known to bring the bridge back, and only while the
 *       bridge is not printing. Without one, it soft-resets again rather than exit.
 *
 * Time asleep does not count: a till that sleeps overnight with the link down wakes up to a
 * relay that reconnects in seconds, not to a watchdog that thinks it has been down for 12 hours.
 */
export interface WatchdogProbe {
  enrolled: boolean;
  connected: boolean;
  rejected: boolean;
  running: boolean;
  /** Marked connected, but nothing has arrived for several heartbeats. Treated as down. */
  stale?: boolean;
}

export type WatchdogPhase = 'ok' | 'watching' | 'soft_reset' | 'probing' | 'network_down' | 'stuck';

export interface WatchdogState {
  phase: WatchdogPhase;
  /** Awake time the relay has been down in this outage. */
  down_ms: number;
  /** Repair actions taken in this outage. */
  attempts: number;
  last_action: 'soft_reset' | 'probe' | 'restart' | 'loop_restart' | null;
  last_action_at: string | null;
  last_result: 'network_down' | 'stuck' | 'recovered' | 'restart_requested' | 'no_supervisor' | null;
  backoff_step: number;
}

export interface Watchdog {
  tick(): void;
  stop(): void;
  state(): WatchdogState;
}

/** Where the backoff step lives between restarts. */
export interface BackoffStore {
  read(): number;
  write(step: number): void;
}

const MAX_BACKOFF_MS = 6 * 3_600_000;

/** `45s`, `15 min`, `2.5 h` — for the log lines a venue reads. */
function span(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 360_000) / 10} h`;
}
const MAX_STEP = 10;
const DEFAULT_MAX_DEFER_MS = 60 * 60_000;
const DEFAULT_STABLE_MS = 10 * 60_000;
const DEFAULT_SOFT_RESET_GRACE_MS = 2 * 60_000;

export function createWatchdog(opts: {
  probe: () => WatchdogProbe;
  /** Awake time disconnected before the first repair. 0 disables the watchdog entirely. */
  limitMs: number;
  now?: () => number;
  intervalMs?: number;
  /** Start a fresh relay loop in this process. Must not throw. */
  softReset: (reason: string) => void;
  /** Can a NEW process reach the cloud right now? Resolves false on any doubt. */
  probeFresh: () => Promise<boolean>;
  /**
   * End this process so a supervisor that is known to restart it does so. Absent when nothing
   * would bring the bridge back — then the watchdog never asks for an exit.
   */
  restart?: (reason: string) => void;
  /** True while the bridge is busy printing. Defers a restart (but only for `maxDeferMs`). */
  inUse?: () => boolean;
  maxDeferMs?: number;
  /** Persists the backoff step, so a restart that did not help is not repeated at once. */
  backoff?: BackoffStore;
  /** How long the relay must stay connected before the backoff is forgotten. */
  stableMs?: number;
  /** How long a fresh loop gets to connect before a new process is asked. */
  softResetGraceMs?: number;
}): Watchdog {
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? 30_000;
  const maxDeferMs = opts.maxDeferMs ?? DEFAULT_MAX_DEFER_MS;
  const stableMs = opts.stableMs ?? DEFAULT_STABLE_MS;
  const graceMs = opts.softResetGraceMs ?? DEFAULT_SOFT_RESET_GRACE_MS;
  let step = Math.max(0, Math.min(MAX_STEP, Math.floor(opts.backoff?.read() ?? 0)));

  /** Doubles per repair cycle that did not help, capped — but never below the configured limit. */
  const effectiveLimitMs = () => Math.min(opts.limitMs * 2 ** step, Math.max(opts.limitMs, MAX_BACKOFF_MS));

  let lastTickAt: number | null = null;
  /** Awake down time in this outage, and in the current repair cycle. */
  let outageMs: number | null = null;
  let cycleMs = 0;
  let stage: 'watch' | 'after_reset' | 'probing' = 'watch';
  /** Set once a restart has been asked for: the process is on its way out, ask nothing more. */
  let restartRequested = false;
  let resetAtCycleMs = 0;
  let deferredSince: number | null = null;
  let connectedSince: number | null = null;
  let loopDeadSince: number | null = null;
  let probeGen = 0;
  const st: WatchdogState = {
    phase: 'ok', down_ms: 0, attempts: 0, last_action: null, last_action_at: null, last_result: null, backoff_step: step,
  };

  const saveStep = (next: number) => {
    step = Math.max(0, Math.min(MAX_STEP, next));
    st.backoff_step = step;
    opts.backoff?.write(step);
  };
  const act = (action: NonNullable<WatchdogState['last_action']>) => {
    st.attempts += 1;
    st.last_action = action;
    st.last_action_at = new Date(now()).toISOString();
  };
  const newCycle = () => {
    cycleMs = 0;
    stage = 'watch';
    resetAtCycleMs = 0;
    deferredSince = null;
    probeGen += 1;
  };
  const endOutage = (because: string) => {
    if (outageMs !== null) {
      log.info(`watchdog: relay is back after ${span(outageMs)} awake (${because})`, {
        event: 'relay.watchdog.cleared', down_ms: outageMs, because, attempts: st.attempts,
      });
      if (st.attempts > 0) st.last_result = 'recovered';
    }
    outageMs = null;
    newCycle();
    st.phase = 'ok';
    st.down_ms = 0;
    st.attempts = 0;
  };

  const tick = () => {
    if (opts.limitMs <= 0 || restartRequested) return;
    markTick('watchdog', intervalMs);
    const at = now();
    // Only awake time counts. A gap far longer than the interval is the machine sleeping (or the
    // process being suspended), and the link being down while nobody could use it is not an outage.
    const elapsed = lastTickAt === null ? 0 : Math.max(0, Math.min(at - lastTickAt, 2 * intervalMs));
    lastTickAt = at;
    const p = opts.probe();
    const connected = p.connected && !p.stale;

    // Connected long enough to trust: whatever came before it worked, or was not needed.
    if (p.enrolled && p.running && connected) {
      connectedSince ??= at;
      if (step > 0 && at - connectedSince >= stableMs) {
        log.info(`watchdog: relay has been connected for ${span(stableMs)} — repair backoff cleared`, {
          event: 'relay.watchdog.backoff_cleared', previous_step: step,
        });
        saveStep(0);
      }
    } else {
      connectedSince = null;
    }

    // An enrolled bridge whose relay loop has ended is offline for good unless something starts it
    // again. Before 1.15.1 nothing did: the watchdog read "not running" as "nothing to watch".
    if (p.enrolled && !p.running) {
      loopDeadSince ??= at;
      if (at - loopDeadSince >= intervalMs) {
        loopDeadSince = null;
        act('loop_restart');
        log.warn('watchdog: the relay loop is not running — starting it again', { event: 'relay.watchdog.loop_restart' });
        opts.softReset('loop not running');
      }
      return;
    }
    loopDeadSince = null;

    if (!p.enrolled || connected || p.rejected) {
      endOutage(connected ? 'connected' : p.rejected ? 'rejected' : 'not-enrolled');
      return;
    }

    if (outageMs === null) {
      outageMs = 0;
      newCycle();
      st.phase = 'watching';
      log.info(`watchdog: relay is down — repairing the connection in place if it stays down for ${span(effectiveLimitMs())} (the bridge keeps printing locally)`, {
        event: 'relay.watchdog.armed', limit_ms: effectiveLimitMs(), backoff_step: step, stale: p.stale || undefined,
      });
    }
    outageMs += elapsed;
    cycleMs += elapsed;
    st.down_ms = outageMs;

    if (stage === 'watch') {
      if (cycleMs < effectiveLimitMs()) return;
      stage = 'after_reset';
      resetAtCycleMs = cycleMs;
      st.phase = 'soft_reset';
      act('soft_reset');
      log.warn(`watchdog: relay down for ${span(outageMs)} — restarting the relay connection in place`, {
        event: 'relay.watchdog.soft_reset', down_ms: outageMs, backoff_step: step, stale: p.stale || undefined,
      });
      opts.softReset(`down for ${Math.round(outageMs / 1000)}s`);
      return;
    }

    if (stage === 'after_reset') {
      if (cycleMs - resetAtCycleMs < graceMs) return;
      stage = 'probing';
      st.phase = 'probing';
      act('probe');
      const gen = probeGen;
      const startedAt = now();
      log.info('watchdog: the fresh connection did not help — checking from a new process whether the cloud is reachable at all', {
        event: 'relay.watchdog.probe', down_ms: outageMs,
      });
      void opts
        .probeFresh()
        .catch(() => false)
        .then((reachable) => {
          // The outage ended (or a new cycle began) while the probe ran: its answer is stale.
          if (gen !== probeGen || outageMs === null) return;
          onProbe(reachable, now() - startedAt);
        });
      return;
    }

    // `probing` with a verdict of `stuck` waiting for a quiet moment lands here on later ticks.
    if (stage === 'probing' && st.phase === 'stuck') tryRestart();
  };

  const onProbe = (reachable: boolean, probeMs: number) => {
    if (!reachable) {
      st.phase = 'network_down';
      st.last_result = 'network_down';
      saveStep(step + 1);
      log.warn(`watchdog: a new process cannot reach the cloud either — this is the network, not the bridge. Printing on this computer carries on; checking again in ${span(effectiveLimitMs())}`, {
        event: 'relay.watchdog.network_down', down_ms: outageMs, probe_ms: probeMs, backoff_step: step,
        next_check_ms: effectiveLimitMs(),
      });
      newCycle();
      return;
    }
    st.phase = 'stuck';
    st.last_result = 'stuck';
    log.error('watchdog: a new process reaches the cloud but this one cannot — this process is stuck', {
      event: 'relay.watchdog.stuck', down_ms: outageMs, probe_ms: probeMs, supervised: Boolean(opts.restart), expected: false,
    });
    tryRestart();
  };

  const tryRestart = () => {
    if (!opts.restart) {
      st.last_result = 'no_supervisor';
      saveStep(step + 1);
      log.warn('watchdog: nothing on this computer would start the bridge again, so it stays up and keeps retrying in place', {
        event: 'relay.watchdog.no_supervisor', backoff_step: step,
      });
      newCycle();
      st.phase = 'watching';
      return;
    }
    // A restart takes local printing down for a few seconds: wait for a quiet moment.
    if (opts.inUse?.()) {
      const first = deferredSince === null;
      deferredSince ??= now();
      if (now() - deferredSince < maxDeferMs) {
        if (first) {
          log.info('watchdog: restart is due, but the bridge is printing — waiting for a quiet moment', {
            event: 'relay.watchdog.deferred', down_ms: outageMs, max_defer_ms: maxDeferMs,
          });
        }
        return;
      }
    }
    // Written BEFORE the exit: the next process reads it, so a restart that does not help is not
    // repeated at once — that is what stops a restart loop.
    saveStep(step + 1);
    act('restart');
    st.last_result = 'restart_requested';
    restartRequested = true;
    const reason = `relay stuck for ${Math.round((outageMs ?? 0) / 1000)}s`;
    log.error(`watchdog: ${reason} — restarting the bridge through its supervisor`, {
      event: 'relay.watchdog.restart', down_ms: outageMs, backoff_step: step, next_limit_ms: effectiveLimitMs(),
      deferred_ms: deferredSince === null ? 0 : now() - deferredSince,
    });
    opts.restart(reason);
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { tick, stop: () => clearInterval(timer), state: () => ({ ...st }) };
}

/** A one-number file next to the other state. Never throws: a watchdog that cannot remember still works. */
export function fileBackoffStore(path: string): BackoffStore {
  return {
    read() {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { step?: unknown };
        return typeof parsed.step === 'number' && Number.isFinite(parsed.step) ? parsed.step : 0;
      } catch {
        return 0;
      }
    },
    write(step) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileDurable(path, `${JSON.stringify({ step, at: new Date().toISOString() })}\n`);
      } catch (err) {
        log.warn(`watchdog: could not save the repair backoff (${err instanceof Error ? err.message : String(err)})`, {
          event: 'relay.watchdog.backoff_save_failed', err,
        });
      }
    },
  };
}

/** Minutes from the environment; default 15, `0` disables. */
export function watchdogLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PRINT_BRIDGE_WATCHDOG_MINUTES?.trim();
  if (raw === undefined || raw === '') return 15 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n * 60_000 : 15 * 60_000;
}

/** Seconds from the environment for the soft-reset grace; tests and drills shorten it. */
export function softResetGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PRINT_BRIDGE_WATCHDOG_GRACE_S?.trim());
  return Number.isFinite(n) && n > 0 ? n * 1000 : DEFAULT_SOFT_RESET_GRACE_MS;
}
