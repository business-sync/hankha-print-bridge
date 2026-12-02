import { log } from './log.js';

/**
 * The computer slept and has woken up.
 *
 * Nothing tells a process that the machine was suspended: its timers simply fire late. A till that
 * sleeps overnight used to wake to a log line saying the event loop had been "blocked for
 * 43584783ms", a relay socket that took 95 s to notice it was dead, and printers that read as
 * unreachable for another minute. A timer that fires this late is a resume, said as one, and the
 * things that would otherwise wait out their own timeouts are told to look again now.
 */
export const RESUME_GAP_MS = (() => {
  // Overridable only so a drill can suspend the process for seconds rather than minutes.
  const n = Number(process.env.PRINT_BRIDGE_RESUME_GAP_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 60_000;
})();

const listeners = new Set<() => void>();

export function onResume(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function noteResume(sleptMs: number): void {
  log.info(`power: this computer was asleep (or the bridge was paused) for ${Math.round(sleptMs / 1000)}s — reconnecting`, {
    event: 'power.resume', slept_ms: sleptMs,
  });
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      log.warn('power: a resume handler failed', { event: 'power.resume_handler_failed', err });
    }
  }
}
