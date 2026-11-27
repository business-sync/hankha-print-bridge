import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { uptime as osUptime } from 'node:os';
import { writeFileDurable } from './durable-fs.js';
import { log } from './log.js';
import { BRIDGE_VERSION } from './version.js';

/**
 * Why the LAST run of this bridge ended, said by the next one.
 *
 * A process that is killed — Task Scheduler's End, an installer, Windows shutting down, a power
 * cut — writes nothing on the way out, so the log of a bridge that "just stopped" used to end
 * mid-sentence with no reason anywhere. Each run now writes a small record when it starts, touches
 * it every minute, and finishes it when it stops on purpose. The next start reads what is there:
 *
 *  - finished with a reason → that reason (a clean stop, a requested restart, a watchdog verdict);
 *  - unfinished, last touched before this computer last booted → `reboot_or_power_loss`;
 *  - unfinished otherwise → `killed_or_crashed`.
 *
 * Counters survive restarts, so `/health` can say how often this has happened.
 */
export type PreviousEnd = 'clean' | 'restart_requested' | 'watchdog' | 'killed_or_crashed' | 'reboot_or_power_loss' | 'first_run';

export interface PreviousRun {
  ended: PreviousEnd;
  version: string | null;
  pid: number | null;
  started_at: string | null;
  /** When it stopped, or when it was last seen alive if it did not get to say. */
  ended_at: string | null;
  uptime_s: number | null;
  reason: string | null;
  exit_code: number | null;
}

interface RunRecord {
  pid: number;
  version: string;
  started_at: string;
  last_alive_at: string;
  ended_at?: string;
  end_reason?: string;
  exit_code?: number;
}

interface RunFile {
  current: RunRecord | null;
  previous: PreviousRun | null;
  counters: { starts: number; unexpected_ends: number; self_restarts: number };
}

export interface RunSummary {
  started_at: string;
  previous_run: PreviousRun;
  counters: RunFile['counters'];
}

let path: string | null = null;
let file: RunFile | null = null;
let summary: RunSummary | null = null;
let aliveTimer: NodeJS.Timeout | null = null;

function read(p: string): RunFile {
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<RunFile>;
    return {
      current: parsed.current ?? null,
      previous: parsed.previous ?? null,
      counters: {
        starts: Number(parsed.counters?.starts) || 0,
        unexpected_ends: Number(parsed.counters?.unexpected_ends) || 0,
        self_restarts: Number(parsed.counters?.self_restarts) || 0,
      },
    };
  } catch {
    return { current: null, previous: null, counters: { starts: 0, unexpected_ends: 0, self_restarts: 0 } };
  }
}

function write(): void {
  if (!path || !file) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileDurable(path, `${JSON.stringify(file)}\n`);
  } catch (err) {
    log.debug(`run-state: could not save (${err instanceof Error ? err.message : String(err)})`, { event: 'run_state.save_failed', err });
  }
}

/** Classify a record the previous process left behind. Exported for tests. */
export function classifyPrevious(rec: RunRecord | null, bootAtMs: number): PreviousRun {
  if (!rec) {
    return { ended: 'first_run', version: null, pid: null, started_at: null, ended_at: null, uptime_s: null, reason: null, exit_code: null };
  }
  const startedMs = Date.parse(rec.started_at);
  const endMs = Date.parse(rec.ended_at ?? rec.last_alive_at);
  const uptime_s = Number.isFinite(startedMs) && Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startedMs) / 1000)) : null;
  let ended: PreviousEnd;
  if (rec.ended_at) {
    // It got to say why, so it stopped deliberately — the only question is which deliberate stop.
    const reason = rec.end_reason ?? '';
    ended = reason.startsWith('watchdog') ? 'watchdog' : rec.exit_code === 75 || reason.includes('restart') ? 'restart_requested' : 'clean';
  } else {
    const lastAlive = Date.parse(rec.last_alive_at);
    ended = Number.isFinite(lastAlive) && lastAlive < bootAtMs ? 'reboot_or_power_loss' : 'killed_or_crashed';
  }
  return {
    ended,
    version: rec.version,
    pid: rec.pid,
    started_at: rec.started_at,
    ended_at: rec.ended_at ?? rec.last_alive_at,
    uptime_s,
    reason: rec.end_reason ?? null,
    exit_code: rec.exit_code ?? null,
  };
}

/** Call once, as the service starts. Logs `app.previous_run` and starts the minute touch. */
export function beginRun(filePath: string, now = new Date()): RunSummary {
  path = filePath;
  file = read(filePath);
  const bootAt = Date.now() - osUptime() * 1000;
  const previous = classifyPrevious(file.current, bootAt);
  file.previous = previous;
  file.counters.starts += 1;
  if (previous.ended === 'killed_or_crashed') file.counters.unexpected_ends += 1;
  if (previous.ended === 'restart_requested' || previous.ended === 'watchdog') file.counters.self_restarts += 1;
  file.current = { pid: process.pid, version: BRIDGE_VERSION, started_at: now.toISOString(), last_alive_at: now.toISOString() };
  write();

  const words: Record<PreviousEnd, string> = {
    first_run: 'no earlier run recorded',
    clean: 'it was stopped on purpose',
    restart_requested: 'it restarted itself on request',
    watchdog: `the watchdog restarted it (${previous.reason ?? 'no reason recorded'})`,
    killed_or_crashed: 'it was killed or crashed without a chance to say so (Task Scheduler End, an installer, Task Manager, or a crash)',
    reboot_or_power_loss: 'the computer restarted, shut down or lost power while it was running',
  };
  (previous.ended === 'killed_or_crashed' ? log.warn : log.info)(`previous run: ${words[previous.ended]}`, {
    event: 'app.previous_run', ended: previous.ended, previous_version: previous.version ?? undefined,
    previous_pid: previous.pid ?? undefined, previous_started_at: previous.started_at ?? undefined,
    previous_ended_at: previous.ended_at ?? undefined, previous_uptime_s: previous.uptime_s ?? undefined,
    reason: previous.reason ?? undefined, exit_code: previous.exit_code ?? undefined,
    starts: file.counters.starts, unexpected_ends: file.counters.unexpected_ends, self_restarts: file.counters.self_restarts,
  });

  aliveTimer = setInterval(() => {
    if (!file?.current) return;
    file.current.last_alive_at = new Date().toISOString();
    write();
  }, 60_000);
  aliveTimer.unref();
  summary = { started_at: now.toISOString(), previous_run: previous, counters: { ...file.counters } };
  return summary;
}

/** Record a deliberate end. Synchronous: it runs on the way out. */
export function endRun(reason: string, exitCode: number): void {
  if (!file?.current || file.current.ended_at) return;
  if (aliveTimer) clearInterval(aliveTimer);
  file.current.ended_at = new Date().toISOString();
  file.current.end_reason = reason;
  file.current.exit_code = exitCode;
  write();
}

export function runSummary(): RunSummary | null {
  return summary;
}

/** Tests only. */
export function resetRunState(): void {
  if (aliveTimer) clearInterval(aliveTimer);
  path = null;
  file = null;
  summary = null;
  aliveTimer = null;
}
