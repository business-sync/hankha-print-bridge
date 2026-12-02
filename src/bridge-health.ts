import { printOutcomes } from './print-outcomes.js';
import type { PrinterReach } from './keepwarm.js';
import { loadRegistry } from './registry.js';
import { relayDiagnostics, relayStatus } from './relay.js';
import { runSummary, type PreviousRun } from './run-state.js';
import type { WatchdogState } from './watchdog.js';

/**
 * One answer to "is this bridge all right", for the POS (`GET /health`) and the cloud (the
 * heartbeat), so both say the same thing.
 *
 *  - `healthy`        printing locally and connected to the cloud
 *  - `cloud_offline`  printing locally; the cloud link is down and is being retried
 *  - `recovering`     the cloud link has been down long enough that the watchdog is repairing it
 *  - `degraded`       a configured network printer is not answering — tickets to it will fail
 *
 * A bridge that does not answer at all is the remaining state, `unavailable`, which only the
 * asker can know. Memory reads only: the POS polls this every 15 seconds.
 */
export type BridgeState = 'healthy' | 'cloud_offline' | 'recovering' | 'degraded';

export interface BridgeHealth {
  state: BridgeState;
  started_at: string | null;
  supervised: string | null;
  restarts: { starts: number; unexpected_ends: number; self_restarts: number } | null;
  previous_run: Pick<PreviousRun, 'ended' | 'ended_at' | 'reason' | 'version'> | null;
  relay: {
    enrolled: boolean;
    connected: boolean;
    down_ms: number | null;
    recovery: Pick<WatchdogState, 'phase' | 'attempts' | 'last_action' | 'last_action_at' | 'last_result'> | null;
  };
  printers_reachable: { checked: number; down: string[] };
  last_print_ok_at: string | null;
  last_print_error_at: string | null;
  last_error: { message: string } | null;
}

let watchdogState: (() => WatchdogState) | null = null;
let reach: ((printerId: string) => PrinterReach) | null = null;

export function registerHealthSources(sources: {
  watchdog?: () => WatchdogState;
  reach?: (printerId: string) => PrinterReach;
}): void {
  if (sources.watchdog) watchdogState = sources.watchdog;
  if (sources.reach) reach = sources.reach;
}

/** What supervises this process, as far as it knows. */
export function supervisedBy(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PRINT_BRIDGE_SUPERVISED?.trim()) return env.PRINT_BRIDGE_SUPERVISED.trim();
  const managed = env.PRINT_BRIDGE_MANAGED?.trim().toLowerCase();
  return managed || null;
}

export function bridgeHealth(): BridgeHealth {
  const relay = relayStatus();
  const diag = relayDiagnostics();
  const wd = watchdogState?.() ?? null;

  const down: string[] = [];
  let checked = 0;
  if (reach) {
    for (const printer of loadRegistry().printers) {
      if (!printer.enabled || printer.transport !== 'network') continue;
      const r = reach(printer.id);
      if (r.reachable === null) continue;
      checked += 1;
      if (r.reachable === false) down.push(printer.id);
    }
  }

  const repairing = wd !== null && (wd.phase === 'soft_reset' || wd.phase === 'probing' || wd.phase === 'stuck');
  const state: BridgeState =
    down.length > 0 ? 'degraded' : relay.enrolled && !relay.connected ? (repairing ? 'recovering' : 'cloud_offline') : 'healthy';

  const run = runSummary();
  const prints = printOutcomes();
  return {
    state,
    started_at: run?.started_at ?? null,
    supervised: supervisedBy(),
    restarts: run ? { ...run.counters } : null,
    previous_run: run
      ? { ended: run.previous_run.ended, ended_at: run.previous_run.ended_at, reason: run.previous_run.reason?.slice(0, 200) ?? null, version: run.previous_run.version }
      : null,
    relay: {
      enrolled: relay.enrolled,
      connected: relay.connected,
      down_ms: diag.down_ms,
      recovery: wd
        ? { phase: wd.phase, attempts: wd.attempts, last_action: wd.last_action, last_action_at: wd.last_action_at, last_result: wd.last_result }
        : null,
    },
    printers_reachable: { checked, down },
    last_print_ok_at: prints.last_print_ok_at,
    last_print_error_at: prints.last_print_error_at,
    last_error: relay.last_error ? { message: relay.last_error } : null,
  };
}
