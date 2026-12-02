/**
 * When this bridge last put paper out, and when it last failed to.
 *
 * Its own module so `queue.ts` can record and `/health` can read without either importing the
 * other's world. Memory only: a restart starts it empty, and `/health` says so with nulls rather
 * than reporting a print from a previous process as if it were this one's.
 */
export interface PrintOutcomes {
  last_print_ok_at: string | null;
  last_print_error_at: string | null;
  last_print_error: { job_id: string; printer_id: string; reason: string | null; certainty: string | null } | null;
  printed: number;
  failed: number;
}

const outcomes: PrintOutcomes = {
  last_print_ok_at: null,
  last_print_error_at: null,
  last_print_error: null,
  printed: 0,
  failed: 0,
};

interface SettledLike {
  job_id: string;
  status: string;
  printer: { id: string };
  result?: { ok: boolean; reason?: string; printed_certainty?: string };
}

export function noteJobOutcome(job: SettledLike, at = new Date()): void {
  if (job.status === 'done' || job.result?.ok) {
    outcomes.last_print_ok_at = at.toISOString();
    outcomes.printed += 1;
    return;
  }
  // `expired` is a job nobody wanted any more, not a printer fault — still worth knowing about.
  outcomes.last_print_error_at = at.toISOString();
  outcomes.failed += 1;
  outcomes.last_print_error = {
    job_id: job.job_id,
    printer_id: job.printer.id,
    reason: job.result?.reason ?? (job.status === 'expired' ? 'expired' : null),
    certainty: job.result?.printed_certainty ?? null,
  };
}

export function printOutcomes(): PrintOutcomes {
  return { ...outcomes, last_print_error: outcomes.last_print_error ? { ...outcomes.last_print_error } : null };
}

/** Tests only. */
export function resetPrintOutcomes(): void {
  outcomes.last_print_ok_at = null;
  outcomes.last_print_error_at = null;
  outcomes.last_print_error = null;
  outcomes.printed = 0;
  outcomes.failed = 0;
}
