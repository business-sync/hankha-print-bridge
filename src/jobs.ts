/*
 * Turning a request into something the queue can print.
 *
 * Two callers reach this — the LAN HTTP routes and the cloud relay — and they must resolve a
 * printer identically, or the same job would go to different hardware depending on which door it
 * came in through.
 *
 * The resolution order is the interesting part:
 *
 *   1. `printer_id`, when given. The cloud sends one for any printer this bridge reported in its
 *      heartbeat, and it is the only way a cloud job reaches a USB or serial printer — one wired
 *      to this machine has no address to name. A LAN client may send one too.
 *   2. `ip:port` matched against the registry, for clients that only know an address: a till on
 *      the original `/print` contract, or a job the server addressed by `target_ip`. A USB entry
 *      given an `address` in `printers.json` is reachable this way as well — the workaround from
 *      before a job could carry an id, and still honoured.
 *   3. An ad-hoc network dial to that `ip:port`. Exactly what the bridge has always done, kept as
 *      the fallback so an unregistered printer still works — but only for an address NO registry
 *      entry claims.
 *   4. The registry's default for the document's kind, when no target was named at all. LAN only:
 *      a cloud job names its printer or is refused.
 *
 * A printer the operator turned off is refused at steps 1 and 2 and must never fall through to 3.
 * The address lookup skips disabled entries, so its "no match" cannot tell "turned off" from "never
 * registered"; dialling anyway would print on the very printer the toggle promised was out of
 * service, and leave it stopping only the jobs that happen to name the printer by id.
 */
import { DEFAULT_PRINTER_PORT, isPrivateIpv4 } from './lan.js';
import { log } from './log.js';
import {
  defaultPrinter, disabledAtAddress, findPrinter, loadRegistry, resolveByAddress,
  DEFAULT_DOTS_PER_LINE, type PrinterRecord, type Registry,
} from './registry.js';
import { parseLabelDocument, parseReceiptDocument, render, RenderError, widthMismatch } from './render/index.js';

/** A raster receipt on 80 mm paper is a few hundred KB; four megabytes is far past any real slip. */
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export interface JobRequest {
  job_id?: string;
  printer_id?: string;
  target?: { ip: string; port: number };
  copies?: number;
  ttl_s?: number;
  payload_base64?: string;
  receipt?: unknown;
  label?: unknown;
  /** Backup targets (KITCHEN_FAILOVER_CONTRACT.md §4.1/§4.2), already shape-checked by `parseFallback`. */
  fallback?: FallbackSpec[];
}

/** One backup target as a request names it. */
export type FallbackSpec = { printer_id: string } | { ip: string; port?: number };

/** A backup target resolved and rendered for, ready for `SubmitInput.fallbacks`. */
export interface PreparedFallback {
  printer: PrinterRecord;
  payload: Buffer;
}

/** At most two backups (three targets in all). */
export const MAX_FALLBACKS = 2;

export type Prepared =
  | {
      ok: true; printer: PrinterRecord; payload: Buffer; copies: number; ttl_s: number | undefined; job_id: string | undefined;
      /** Usable backups, in order. Empty when none were asked for or none could be used. */
      fallbacks: PreparedFallback[];
    }
  | { ok: false; status: number; reason: string; errors?: string[]; expected?: number };

/**
 * Check the SHAPE of a request's `fallback`: absent, or an array of at most two
 * `{printer_id}` / `{ip, port?}` objects. A malformed field is the caller's bug and a 400; an entry
 * that is well-formed but cannot be used (unknown id, a printer turned off, a public address) is
 * dropped later with a log line, because the primary is still worth printing on.
 */
export function parseFallback(value: unknown): { ok: true; entries: FallbackSpec[] } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, entries: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'fallback must be an array of { printer_id } or { ip, port? }' };
  if (value.length > MAX_FALLBACKS) return { ok: false, error: `fallback takes at most ${MAX_FALLBACKS} entries` };
  const entries: FallbackSpec[] = [];
  for (const raw of value) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'each fallback entry must be { printer_id } or { ip, port? }' };
    }
    if (typeof entry.printer_id === 'string' && entry.printer_id.trim()) {
      entries.push({ printer_id: entry.printer_id.trim() });
      continue;
    }
    if (typeof entry.ip === 'string' && entry.ip.trim()) {
      if (entry.port !== undefined && entry.port !== null && (typeof entry.port !== 'number' || !Number.isInteger(entry.port))) {
        return { ok: false, error: 'fallback port must be an integer' };
      }
      entries.push({ ip: entry.ip.trim(), ...(typeof entry.port === 'number' ? { port: entry.port } : {}) });
      continue;
    }
    return { ok: false, error: 'each fallback entry must be { printer_id } or { ip, port? }' };
  }
  return { ok: true, entries };
}

/** Resolve one backup by the primary's own rules (id; address in the registry; private ad-hoc dial). */
export function resolveFallbackPrinter(registry: Registry, spec: FallbackSpec): PrinterRecord | { error: string } {
  if ('printer_id' in spec) {
    const printer = findPrinter(registry, spec.printer_id);
    if (!printer) return { error: `no printer with id '${spec.printer_id}'` };
    if (!printer.enabled) return { error: disabledError(printer) };
    return printer;
  }
  const target = targetFrom(spec.ip, spec.port);
  if (!target) return { error: `${spec.ip}:${spec.port ?? DEFAULT_PRINTER_PORT} is not a private (RFC1918) IPv4 address and port` };
  return resolveTarget(registry, target.ip, target.port);
}

/** The one line every dropped backup gets. */
export function logFallbackDropped(where: string, spec: unknown, why: string, extra: Record<string, unknown> = {}): void {
  log.warn(`${where}: backup printer ${JSON.stringify(spec)} not used — ${why}`, {
    event: 'jobs.fallback_dropped', route: where, fallback: JSON.stringify(spec), reason: why, ...extra,
  });
}

/**
 * Resolve and render every backup for an already-prepared primary. Raw bytes go to a backup only
 * when it speaks the primary's printer language (they were built for one); a document is rendered
 * for each backup's own head. Anything unusable is dropped with a log line, never an error.
 */
function prepareFallbacks(
  specs: FallbackSpec[] | undefined,
  primary: PrinterRecord,
  payload: Buffer,
  document: Parameters<typeof render>[0] | null,
): PreparedFallback[] {
  if (!specs || specs.length === 0) return [];
  const registry = loadRegistry();
  const out: PreparedFallback[] = [];
  for (const spec of specs.slice(0, MAX_FALLBACKS)) {
    const resolved = resolveFallbackPrinter(registry, spec);
    if ('error' in resolved) {
      logFallbackDropped('jobs', spec, resolved.error);
      continue;
    }
    if (document === null) {
      if (resolved.language !== primary.language) {
        logFallbackDropped('jobs', spec, `it speaks ${resolved.language}, and these bytes were built for ${primary.language}`);
        continue;
      }
      out.push({ printer: resolved, payload });
      continue;
    }
    try {
      const bytes = render(document, resolved);
      if (bytes.length > MAX_PAYLOAD_BYTES) {
        logFallbackDropped('jobs', spec, `the document renders to ${bytes.length} bytes on it`);
        continue;
      }
      out.push({ printer: resolved, payload: bytes });
    } catch (err) {
      if (!(err instanceof RenderError)) throw err;
      logFallbackDropped('jobs', spec, `the document does not render on it (${err.errors.slice(0, 2).join('; ')})`);
    }
  }
  return out;
}

/**
 * Stricter checks for the LAN API, off for every other caller.
 *
 * `declaredWidth` is the line width the terminal says it laid the slip out for. With it set, a
 * width that is not the printer's is a structured `width_mismatch` instead of whatever the renderer
 * would have done with it.
 */
export interface PrepareOptions {
  lan?: { declaredWidth: number };
}

/** A target the registry has never heard of. Network only — the other transports need real config. */
export function adHocNetworkPrinter(ip: string, port: number): PrinterRecord {
  return {
    id: `net:${ip}:${port}`,
    name: `${ip}:${port}`,
    transport: 'network',
    type: 'receipt',
    language: 'escpos',
    enabled: true,
    address: ip,
    port,
    dots_per_line: DEFAULT_DOTS_PER_LINE,
  };
}

/** The one sentence every refusal of a turned-off printer uses, so LAN and cloud callers read alike. */
function disabledError(printer: PrinterRecord, target?: { ip: string; port: number }): string {
  return `printer '${printer.id}'${target ? ` at ${target.ip}:${target.port}` : ''} is disabled on this bridge`;
}

/**
 * Resolve a bare `ip:port`, for the LAN routes and the relay alike.
 *
 * Three answers, in this order: an enabled registry entry that claims the address; a refusal if a
 * DISABLED entry claims it; otherwise an ad-hoc dial. The middle one is the point — see the note
 * at the top of this file.
 *
 * An enabled entry wins over a disabled one at the same address, so retiring a printer and moving
 * a new one onto its IP does not leave the new one blocked by the old entry.
 */
function resolveTarget(registry: Registry, ip: string, port: number): PrinterRecord | { error: string } {
  const registered = resolveByAddress(registry, ip, port);
  if (registered) return registered;
  const off = disabledAtAddress(registry, ip, port);
  if (off) return { error: disabledError(off, { ip, port }) };
  return adHocNetworkPrinter(ip, port);
}

function resolvePrinter(request: JobRequest, wants: 'receipt' | 'label'): PrinterRecord | { error: string } {
  const registry = loadRegistry();

  if (request.printer_id) {
    const printer = findPrinter(registry, request.printer_id);
    if (!printer) return { error: `no printer with id '${request.printer_id}'` };
    if (!printer.enabled) return { error: disabledError(printer) };
    return printer;
  }

  if (request.target) {
    const { ip, port } = request.target;
    if (!isPrivateIpv4(ip)) return { error: 'target.ip must be a private (RFC1918) IPv4 address' };
    return resolveTarget(registry, ip, port);
  }

  const fallback = defaultPrinter(registry, wants);
  if (fallback) return fallback;
  return {
    error:
      registry.printers.length === 0
        ? 'no printers are configured — add one with PUT /printers, or send target.ip'
        : `no default ${wants} printer — set default_${wants}_printer, or name one with printer_id`,
  };
}

/**
 * Validate, resolve and render.
 *
 * Everything that can go wrong is returned rather than thrown, with the HTTP status the caller
 * should use, because both callers need to report a reason and only one of them is HTTP.
 */
export function prepare(request: JobRequest, options: PrepareOptions = {}): Prepared {
  const forms = [request.payload_base64, request.receipt, request.label].filter((v) => v !== undefined);
  if (forms.length === 0) {
    return { ok: false, status: 400, reason: 'invalid-body', errors: ['send exactly one of payload_base64, receipt or label'] };
  }
  if (forms.length > 1) {
    return { ok: false, status: 400, reason: 'invalid-body', errors: ['send only one of payload_base64, receipt or label'] };
  }

  const copies = Number.isInteger(request.copies) ? Math.min(20, Math.max(1, request.copies as number)) : 1;
  const ttl_s = Number.isInteger(request.ttl_s) && (request.ttl_s as number) > 0
    ? Math.min(3600, request.ttl_s as number)
    : undefined;

  const wants: 'receipt' | 'label' = request.label !== undefined ? 'label' : 'receipt';
  const resolved = resolvePrinter(request, wants);
  if ('error' in resolved) return { ok: false, status: 400, reason: 'unknown-printer', errors: [resolved.error] };
  const printer = resolved;

  // Raw passthrough. Kept forever: it is the contract every existing client speaks, and the escape
  // hatch for anything the document model cannot express.
  if (request.payload_base64 !== undefined) {
    if (typeof request.payload_base64 !== 'string') {
      return { ok: false, status: 400, reason: 'invalid-body', errors: ['payload_base64 must be a string'] };
    }
    const payload = Buffer.from(request.payload_base64, 'base64');
    if (payload.length === 0) {
      return { ok: false, status: 400, reason: 'invalid-payload', errors: ['payload_base64 decoded to zero bytes'] };
    }
    if (payload.length > MAX_PAYLOAD_BYTES) {
      return { ok: false, status: 413, reason: 'payload-too-large', errors: [`${payload.length} bytes exceeds the ${MAX_PAYLOAD_BYTES} byte limit`] };
    }
    return { ok: true, printer, payload, copies, ttl_s, job_id: request.job_id, fallbacks: prepareFallbacks(request.fallback, printer, payload, null) };
  }

  const parsed = request.label !== undefined
    ? parseLabelDocument(request.label)
    : parseReceiptDocument(request.receipt);
  if (!parsed.document) {
    return { ok: false, status: 400, reason: 'invalid-document', errors: parsed.errors };
  }

  if (options.lan) {
    const mismatch = widthMismatch(parsed.document, printer, options.lan.declaredWidth);
    if (mismatch) {
      return {
        ok: false,
        status: 422,
        reason: 'width_mismatch',
        expected: mismatch.expected,
        errors: [`printer '${printer.id}' prints ${mismatch.expected} dots per line`],
      };
    }
  }

  try {
    const payload = render(parsed.document, printer);
    if (payload.length > MAX_PAYLOAD_BYTES) {
      return { ok: false, status: 413, reason: 'payload-too-large', errors: [`the rendered document is ${payload.length} bytes`] };
    }
    return {
      ok: true, printer, payload, copies, ttl_s, job_id: request.job_id,
      fallbacks: prepareFallbacks(request.fallback, printer, payload, parsed.document),
    };
  } catch (err) {
    if (err instanceof RenderError) return { ok: false, status: 422, reason: 'render-failed', errors: err.errors };
    throw err;
  }
}

export interface LanJobRequest {
  printer_id: string;
  document: unknown;
  dots_per_line: number;
  expires_in_s: number;
  /** Registry ids only, at most two (contract §4.3). */
  fallback_printer_ids?: string[];
}

export interface LanPreparedFallback extends PreparedFallback {
  rendered_dots: number | undefined;
}

export type LanPrepared =
  | {
      ok: true; printer: PrinterRecord; payload: Buffer; ttl_s: number; rendered_dots: number | undefined;
      fallbacks: LanPreparedFallback[];
    }
  | { ok: false; status: number; reason: string; errors?: string[]; expected?: number };

/**
 * `prepare`, as the LAN API needs it.
 *
 * Two differences, both about trust. A LAN caller may name a printer only by REGISTRY ID: there is
 * no `target`, no raw bytes, no address — a signed terminal still must not be able to make this
 * machine dial an arbitrary host. And a registry id that is not (or no longer) there is a
 * rejection the terminal can act on, never a fall back to some address.
 *
 * Everything past that — parsing, the size cap, rendering — is `prepare`, so a document means the
 * same thing whichever door it came in by.
 */
export function prepareLan(request: LanJobRequest): LanPrepared {
  const registry = loadRegistry();
  const printer = findPrinter(registry, request.printer_id);
  if (!printer) {
    return { ok: false, status: 422, reason: 'printer_unknown', errors: [`no printer with id '${request.printer_id}' on this bridge`] };
  }
  if (!printer.enabled) {
    return { ok: false, status: 422, reason: 'printer_disabled', errors: [disabledError(printer)] };
  }

  const kind = (request.document as { kind?: unknown } | null | undefined)?.kind;
  const prepared = prepare(
    {
      printer_id: printer.id,
      copies: 1,
      ttl_s: request.expires_in_s,
      ...(kind === 'label' ? { label: request.document } : { receipt: request.document }),
    },
    { lan: { declaredWidth: request.dots_per_line } }
  );
  if (prepared.ok) {
    /*
     * Backups (contract §4.3): each id must exist and be on at submit time — a terminal naming a
     * backup this Bridge does not have is a configuration error it must hear about — but one whose
     * paper width is not the width the slip was laid out for is only dropped: the primary still
     * prints it, and a backup that would wrap every line is no backup.
     */
    const fallbacks: LanPreparedFallback[] = [];
    for (const id of request.fallback_printer_ids ?? []) {
      const backup = findPrinter(registry, id);
      if (!backup || !backup.enabled) {
        return {
          ok: false, status: 422, reason: 'unknown_fallback_printer',
          errors: [backup ? disabledError(backup) : `no printer with id '${id}' on this bridge`],
        };
      }
    }
    for (const id of request.fallback_printer_ids ?? []) {
      const backup = findPrinter(registry, id) as PrinterRecord;
      if (backup.dots_per_line !== undefined && backup.dots_per_line !== request.dots_per_line) {
        logFallbackDropped('lan', id, `it prints ${backup.dots_per_line} dots per line, and this slip was laid out for ${request.dots_per_line}`);
        continue;
      }
      const rendered = prepare(
        { printer_id: backup.id, copies: 1, ttl_s: request.expires_in_s, ...(kind === 'label' ? { label: request.document } : { receipt: request.document }) },
        { lan: { declaredWidth: request.dots_per_line } }
      );
      if (!rendered.ok) {
        logFallbackDropped('lan', id, `${rendered.reason}${rendered.errors ? ` (${rendered.errors.slice(0, 2).join('; ')})` : ''}`);
        continue;
      }
      fallbacks.push({ printer: rendered.printer, payload: rendered.payload, rendered_dots: rendered.printer.dots_per_line });
    }
    return {
      ok: true, printer: prepared.printer, payload: prepared.payload, ttl_s: prepared.ttl_s ?? request.expires_in_s,
      rendered_dots: prepared.printer.dots_per_line, fallbacks,
    };
  }
  if (prepared.status === 413) return { ...prepared, reason: 'payload_too_large' };
  if (prepared.reason === 'invalid-document') return { ...prepared, reason: 'invalid_document' };
  if (prepared.reason === 'render-failed') return { ...prepared, reason: 'render_failed' };
  return prepared;
}

/**
 * Resolve the printer a CLOUD job is addressed to.
 *
 * Beside `resolvePrinter` because the two must agree on what a turned-off printer means; they
 * differ only in what a job can carry. A relay job has a `printer_id` or a `target_ip`, never a
 * registry default, and its address arrives as raw wire values that `targetFrom` still has to vet.
 *
 * A `printer_id` that names an entry is FINAL. If that entry is turned off the job is refused, not
 * re-routed by address: a server that sent both meant the id, and printing somewhere else would be
 * worse than not printing. An id this bridge has never heard of still falls back to the address,
 * as it always has — that is a server holding a stale registry, not a decision.
 */
export function resolveRelayPrinter(
  registry: Registry,
  job: { printer_id?: string; target_ip: string | null; target_port: number },
): PrinterRecord | { error: string } {
  const named = job.printer_id ? findPrinter(registry, job.printer_id) : null;
  if (named) return named.enabled ? named : { error: disabledError(named) };

  const target = targetFrom(job.target_ip, job.target_port);
  if (target) return resolveTarget(registry, target.ip, target.port);

  return { error: `no printer matches ${job.printer_id ?? `${job.target_ip}:${job.target_port}`}` };
}

/**
 * Render a document that arrived over the RELAY, for an already-resolved printer.
 *
 * Split out of `prepare()` because the relay resolves its own printer — it has to, in order to
 * report `device-missing` with the id or address the server actually sent — but must not then
 * re-implement parsing, the size cap, or the `RenderError` handling. Everything here is the
 * same code path `POST /jobs` takes; only the resolution step differs.
 *
 * The kind is taken from the document itself rather than from a separate field: the server
 * carries one opaque `document` and the two shapes are already tagged, so a second field could
 * only ever disagree with it.
 */
export function renderJobDocument(
  document: unknown,
  printer: PrinterRecord,
): { ok: true; payload: Buffer } | { ok: false; errors: string[] } {
  const kind = (document as { kind?: unknown } | null | undefined)?.kind;
  const parsed = kind === 'label' ? parseLabelDocument(document) : parseReceiptDocument(document);
  if (!parsed.document) return { ok: false, errors: parsed.errors };
  try {
    const payload = render(parsed.document, printer);
    if (payload.length > MAX_PAYLOAD_BYTES) {
      return { ok: false, errors: [`the rendered document is ${payload.length} bytes`] };
    }
    return { ok: true, payload };
  } catch (err) {
    if (err instanceof RenderError) return { ok: false, errors: err.errors };
    throw err;
  }
}

/** The `ip`/`port` shape the legacy `/print` route and every relay job still use. */
export function targetFrom(ip: unknown, port: unknown): { ip: string; port: number } | null {
  if (typeof ip !== 'string' || !isPrivateIpv4(ip)) return null;
  const resolved = port === undefined || port === null ? DEFAULT_PRINTER_PORT : port;
  if (typeof resolved !== 'number' || !Number.isInteger(resolved) || resolved <= 0 || resolved >= 65536) return null;
  return { ip, port: resolved };
}
