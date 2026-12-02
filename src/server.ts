import { timingSafeEqual } from 'node:crypto';
import { bridgeHealth, type BridgeHealth } from './bridge-health.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { arch, hostname, platform } from 'node:os';
import {
  containerSuspect,
  DEFAULT_PRINTER_PORT,
  isPrivateIpv4,
  localInterfaces,
  runScan,
  tcpPing,
} from './lan.js';
import { discoverAll, transportAvailability } from './discovery.js';
import { isValidEnrollCode, normalizeEnrollCode } from './enroll-code.js';
import { logFallbackDropped, parseFallback, prepare, targetFrom, type FallbackSpec, type JobRequest } from './jobs.js';
import { log } from './log.js';
import { collectSnapshot } from './diagnostics.js';
import { INDEX_CSP, INDEX_HTML } from './page.js';
import {
  beginAction,
  consumeConfirmToken,
  currentAction,
  endAction,
  gatePairingRequest,
  gateServiceRequest,
  issueConfirmToken,
} from './service-control.js';
import { serviceReport } from './service.js';
import {
  cancelReboot,
  clearLogs,
  DEFAULT_REBOOT_DELAY_SECONDS,
  logFileInfo,
  rebootPending,
  registerAutostart,
  restartService,
  scheduleReboot,
  uninstallService,
  type ActionOutcome,
  type UninstallScope,
} from './service-actions.js';
import { describeJob, isSafeJobId, queue, SpoolWriteError, targetAddress, type JobRecord } from './queue.js';
import {
  defaultPrinter,
  disabledAtAddress,
  findPrinter,
  loadRegistry,
  parseRegistry,
  registryPath,
  resolveByAddress,
  saveRegistry,
} from './registry.js';
import { corsAllowOrigin, isAllowedPrinterPort, originVerdict } from './origin-guard.js';
import { loadState, stateDir, statePath } from './identity.js';
import { enroll, isRelayRejected, isRelayRunning, relayStatus, startRelay, wakeRelay } from './relay.js';
import { resolveSample, SAMPLE_DOCS, sampleFor, type SampleRequest } from './samples.js';
import { activeLanPairing } from './lan-pair.js';
import { pairingHandoffTarget, pairingSnapshot, restartPairing } from './pairing.js';
import { qrSvg } from './qr.js';
import { printerStatuses } from './status.js';
import { render } from './render/index.js';
import { driverFor } from './transports/index.js';
import { BRIDGE_SERVICE, BRIDGE_VERSION } from './version.js';

// Re-exported so existing importers of `server.js` keep working after the constants moved.
export { BRIDGE_SERVICE, BRIDGE_VERSION };
export { DEFAULT_PRINTER_PORT, type ScanResult } from './lan.js';

const PROBE_TIMEOUT_MS = 2000;
const IDENTIFY_TIMEOUT_MS = 1500;
/**
 * How long the synchronous `/print` waits.
 *
 * Matched to the POS terminal's own `PRINT_TIMEOUT_MS` (8000, in
 * `features/printer/transports/network-transport.ts`). A bridge that waits longer than its caller
 * only produces a job nobody is listening for any more.
 */
const SYNC_PRINT_TIMEOUT_MS = Number(process.env.PRINT_BRIDGE_SYNC_TIMEOUT_MS) || 8000;
/**
 * How the wait is spent on a network printer.
 *
 * A printer that has sat idle for a few minutes can take several seconds to answer again. A venue
 * on 1.14.3 lost kitchen and pizza tickets this way all evening: each attempt was cut at 2 s, two
 * fitted in a 5 s retry window, and the route gave up at 4.8 s of the POS's 8 s — while the
 * printer took the very next ticket in a millisecond. Relay jobs to the same printers, which
 * retry for longer, connected on their second try after exactly 3020 ms: Windows' first SYN
 * retransmit, which a 2 s attempt never lives to see.
 *
 * So connects are STAGGERED instead (`sendToPrinter`): a fresh connection every second, the
 * earlier ones left open for their own retransmits, the first one accepted takes the ticket. They
 * run until one connect window before the deadline less a margin, so a send is never cut off
 * mid-connect and reported as `unknown`, which would withhold the POS's retry. Nothing is written
 * until one socket is accepted, so this cannot print anything twice.
 *
 * The retry window still applies to the other transports (a busy USB queue), and to a network
 * send that failed fast enough to leave room for another.
 */
const SYNC_MARGIN_MS = 1000;
const SYNC_CONNECT_WINDOW_MS = Math.max(250, SYNC_PRINT_TIMEOUT_MS - SYNC_MARGIN_MS);
const SYNC_CONNECT_STAGGER_MS = 1000;
const SYNC_RETRY_WINDOW_MS = Math.max(0, SYNC_PRINT_TIMEOUT_MS - 2000 - SYNC_MARGIN_MS);
/**
 * How long `POST /printers/:id/test` waits.
 *
 * Longer than the synchronous print above, because a test slip is worth a little more patience
 * than a customer's receipt — but bounded, because a person is watching a button.
 */
const TEST_PRINT_TIMEOUT_MS = 12_000;
/** Ample for a full-width raster receipt; small enough that a bad client cannot exhaust memory. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function isValidPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536;
}

/**
 * Only ever dial RFC1918 space, so the bridge can never be used to reach the public internet
 * from inside the venue's network.
 */
function isDialableTarget(ip: unknown): ip is string {
  return typeof ip === 'string' && isPrivateIpv4(ip);
}

/**
 * An address the caller names directly may be dialed only on a printer port, unless the operator
 * registered a printer at exactly that `ip:port` (enabled or not — a disabled one is refused later
 * with its own reason). Without this, the ad-hoc target was a raw TCP pipe to any port on any
 * private host: a router's admin page, a NAS, another till's bridge.
 */
function isAllowedAdHocTarget(ip: string, port: number): boolean {
  if (isAllowedPrinterPort(port)) return true;
  const registry = loadRegistry();
  return resolveByAddress(registry, ip, port) !== null || disabledAtAddress(registry, ip, port) !== null;
}

/**
 * A backup the caller names by address is an ad-hoc dial exactly like the primary, so it gets the
 * same printer-port rule (`isAllowedAdHocTarget`). One that fails is dropped with a log line, like
 * every other unusable backup: the primary is still worth printing on. Backups named by
 * `printer_id` come from the operator's registry and are not limited by it.
 */
function permitFallbackTargets(entries: FallbackSpec[], where: string): FallbackSpec[] {
  return entries.filter((spec) => {
    if ('printer_id' in spec) return true;
    const port = spec.port ?? DEFAULT_PRINTER_PORT;
    if (isAllowedAdHocTarget(spec.ip, port)) return true;
    logFallbackDropped(where, spec, `port ${port} is not a printer port`);
    return false;
  });
}

const PORT_NOT_ALLOWED = {
  ok: false,
  reason: 'port-not-allowed',
  errors: ['that port is not a printer port; register the printer, or add the port to PRINT_BRIDGE_ALLOWED_PORTS'],
} as const;

type BodyOutcome = { ok: true; value: unknown } | { ok: false; reason: 'invalid-json' | 'body-too-large' };

function readJsonBody(req: IncomingMessage): Promise<BodyOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (outcome: BodyOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // Bounded, because this process is reachable from the whole venue LAN when it binds beyond
      // loopback and an unbounded body is a one-line denial of service.
      if (size > MAX_BODY_BYTES) {
        finish({ ok: false, reason: 'body-too-large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        finish({ ok: true, value: undefined });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch (err) {
        log.warn(`request body is not valid JSON (${size} bytes)`, { event: 'http.bad_body', bytes: size, err });
        finish({ ok: false, reason: 'invalid-json' });
      }
    });
    req.on('error', (err) => {
      log.warn('request body could not be read', { event: 'http.body_error', err });
      finish({ ok: false, reason: 'invalid-json' });
    });
  });
}

function withCors(req: IncomingMessage, res: ServerResponse): void {
  // Granted only to the origins `origin-guard.ts` trusts (the deployed POS, loopback dev servers,
  // our own page, PRINT_BRIDGE_ALLOWED_ORIGINS). A refused origin gets no CORS headers at all, and
  // the handler then answers it 403 before any route runs.
  const allowOrigin = corsAllowOrigin(req);
  if (allowOrigin === null) return;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (allowOrigin !== '*') res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  // `Authorization` is listed even when no token is configured. Omitting it makes the browser
  // fail the PREFLIGHT for any request that carries the header, and a failed preflight is
  // indistinguishable from an unreachable bridge — the request never leaves the browser and
  // nothing is logged on either side.
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  // Chrome's Private Network Access preflight: a page on a public origin reaching a private
  // address needs this or the request is blocked before it arrives.
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

/**
 * Take the CORS grant back off, for the one family that must not have it.
 *
 * `withCors` runs first for every request — before the target is even parsed, so a malformed one
 * still gets a usable answer — and this undoes it once the path is known. A cross-origin `fetch`
 * at `/service/*` then fails its preflight, and the request that would reboot a till never
 * leaves the attacking page.
 */
function withoutCors(res: ServerResponse): void {
  res.removeHeader('Access-Control-Allow-Origin');
  res.removeHeader('Access-Control-Allow-Methods');
  res.removeHeader('Access-Control-Allow-Headers');
  res.removeHeader('Access-Control-Allow-Private-Network');
}

/**
 * Shared secret for the LAN surface, when one is configured.
 *
 * Empty by default, because the shipped default binds loopback where the OS is the boundary.
 * It matters the moment a bridge binds 0.0.0.0 on a shop box: without it, anything on the
 * venue's Wi-Fi — including a guest phone — can drive the printers.
 */
function bridgeToken(): string {
  return process.env.PRINT_BRIDGE_TOKEN?.trim() ?? '';
}

/**
 * Constant-time bearer check.
 *
 * `timingSafeEqual` throws on a length mismatch, so the length is compared first — and that
 * comparison leaks only the token's LENGTH, which is not the secret.
 */
function isAuthorized(req: IncomingMessage): boolean {
  const expectedToken = bridgeToken();
  if (!expectedToken) return true;
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length).trim());
  const expected = Buffer.from(expectedToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Is this request coming from the machine the bridge runs on?
 *
 * The gate on `POST /enroll`, and the only thing standing between a venue's printers and anyone
 * else on its wifi. Two facts make it load-bearing rather than defensive: `isAuthorized()` above
 * returns TRUE when no token is configured — the default, and what both installers ship — and the
 * Windows installer binds `0.0.0.0` so other tills can reach the bridge. Without this check, a
 * guest on the café wifi could POST a pairing code from their own Hankha organisation and
 * silently take ownership of the shop's bridge, receiving every subsequent bill and kitchen
 * ticket.
 *
 * Physical access to the till is the trust boundary here, exactly as it is for the `--enroll`
 * CLI, which asks for no credential either.
 *
 * The whole 127/8 block counts, not just 127.0.0.1: macOS and Linux both route it entirely to
 * the loopback interface, and a request that arrives on lo cannot have crossed the network.
 * IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is how a dual-stack listener reports an IPv4 client, so
 * it is the form this actually sees on a default Windows install.
 */
function isLoopbackRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress?.trim().toLowerCase();
  if (!remote) return false;
  if (remote === '::1') return true;
  const v4 = remote.startsWith('::ffff:') ? remote.slice('::ffff:'.length) : remote;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Run an async route body so that a throw becomes a 500 rather than a dead socket.
 *
 * Both route blocks below were bare `void (async () => …)()` with no catch, which made every
 * unexpected throw cost twice: the client got no response at all and waited out its own timeout,
 * AND the rejection was unhandled, which under Node's default ends the process. `prepare()` in
 * jobs.ts deliberately re-throws anything that is not a RenderError, so a body that reached a
 * renderer in an unexpected shape took the bridge down with it.
 *
 * `headersSent` matters: a throw AFTER a successful `sendJson` must not try to answer twice.
 */
function runRoute(res: ServerResponse, body: () => Promise<void>): void {
  void body().catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    log.error(`request failed: ${detail}`, { event: 'request.failed', err, expected: false });
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, 500, { ok: false, reason: 'internal-error', detail });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

/**
 * The only route that answers with anything but JSON.
 *
 * `no-store` rather than an ETag: the page is a few tens of kilobytes over loopback, and the one
 * situation where caching would bite is the one that matters — an operator reloading after an
 * upgrade and being shown the previous build's page while support asks them what it says.
 */
function sendHtml(res: ServerResponse, html: string): void {
  const data = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': data.length,
    'Content-Security-Policy': INDEX_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

/**
 * Bring-your-own TLS.
 *
 * Deliberately NOT a certificate this project issues or renews: a scheme that mints a public
 * cert per bridge needs a DNS zone, an ACME pipeline on every shop PC, and public A records
 * pointing at private IPs — which DNS-rebinding protection drops on many venue routers, and
 * which cannot resolve at all during the internet outage it would exist to survive. A venue
 * that already has its own cert (or an MDM-pushed CA) can use it here in two env vars.
 */
function tlsOptions(): { key: Buffer; cert: Buffer } | null {
  const certPath = process.env.PRINT_BRIDGE_TLS_CERT?.trim();
  const keyPath = process.env.PRINT_BRIDGE_TLS_KEY?.trim();
  if (!certPath || !keyPath) return null;
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

export function isTlsEnabled(): boolean {
  return Boolean(process.env.PRINT_BRIDGE_TLS_CERT?.trim() && process.env.PRINT_BRIDGE_TLS_KEY?.trim());
}

/* -------------------------------------------------------------------------- route bodies */

/**
 * The original synchronous print, now going through the queue.
 *
 * Its request and response shapes are FROZEN: `network-transport.ts` in the POS terminal sends
 * exactly `{ip, port, payload_base64}` and treats an HTTP 200 whose body says `ok: true` as proof
 * the receipt printed. So this still blocks until the job settles, and still answers with the same
 * two shapes it always has.
 *
 * What changed underneath is worth stating: the job now takes its turn in the printer's lane
 * instead of opening a socket immediately. That serialises two tills printing to one printer,
 * which is a fix, not a regression — concurrent writes to one device shred both tickets.
 */
/*
 * The shape and normalization of a pairing code live in `enroll-code.ts`, shared with
 * `--enroll`. Checked locally either way, so an obvious typo is answered instantly and in the
 * operator's own words, rather than after a round trip that comes back as the API's
 * deliberately vague "not valid, already used, or expired" — wording that exists so the
 * endpoint is not an oracle, and which is unhelpful when the real problem is a transposed
 * character. Checking here also keeps the API's per-IP enrolment limiter for real attempts.
 */

/**
 * Pair this bridge with a venue, from the browser on the machine it runs on.
 *
 * The reason this exists rather than leaving it to `--enroll`: the command the POS used to print
 * cannot be run as shown. Neither installer puts `hankha-print-bridge` on PATH — on Windows it
 * lives under `%ProgramFiles%\Hankha\Print Bridge\`, and the macOS .dmg keeps it inside the app
 * bundle — so an operator following the instructions to the letter got `command not found`.
 * Worse on the .pkg, where the daemon runs as root: a bare `--enroll` writes the token into the
 * user's own Application Support directory (`identity.ts`), reports success, and never connects.
 *
 * Opening the address the installer already printed and pasting the code has none of those
 * failure modes, and needs no terminal at all.
 */
async function handleEnroll(res: ServerResponse, record: Record<string, unknown>): Promise<void> {
  const raw = typeof record.code === 'string' ? record.code : '';
  const normalized = normalizeEnrollCode(raw);

  if (!isValidEnrollCode(normalized)) {
    sendJson(res, 400, { ok: false, reason: 'invalid-code-format' });
    return;
  }

  // A second enrolment moves this machine's printers to whichever organisation supplied the
  // code, so it is never the incidental outcome of a pasted string. `force` makes re-pairing
  // possible without making it accidental.
  //
  // Read from disk rather than from `relayStatus()`: that reports on the LOOP, which is false
  // whenever the relay has not started — including on a bridge that is paired but whose relay
  // never came up. Treating that as unpaired would let a stray code quietly move a venue's
  // bridge in precisely the situation where nobody is watching it work.
  if (loadState().token && record.force !== true) {
    sendJson(res, 409, { ok: false, reason: 'already-enrolled' });
    return;
  }

  try {
    const { bridge_id } = await enroll(normalized);

    // Connect NOW. `--enroll` tells the operator to restart the service, which is fine for a
    // command line and useless here: the POS is sitting on "Waiting for the bridge to connect…"
    // and would wait forever. `startRelay` is guarded against a double start, so the only case
    // it declines is a forced re-pair over a live loop — which keeps the OLD token in its
    // closure, and is the one time a restart genuinely is required. Say so instead of implying
    // success.
    const wasRunning = isRelayRunning();
    // A loop that is only waiting out a rejected token re-reads its credential when woken, so a
    // forced re-pair over it needs no restart either.
    const wasRejected = wasRunning && isRelayRejected();
    if (!wasRunning) startRelay();
    else if (wasRejected) wakeRelay();

    log.info(`enrolled as bridge ${bridge_id} from the local page`, {
      event: 'relay.enrolled', bridge_id, source: 'page',
    });
    sendJson(res, 200, { ok: true, bridge_id, restart_required: wasRunning && !wasRejected });
  } catch (err) {
    // The API answers every enrolment failure identically on purpose. Pass its sentence straight
    // through rather than inventing a more specific one this side cannot actually justify.
    const message = err instanceof Error ? err.message : 'Enrollment failed.';
    log.warn(`enrolment from the local page failed: ${message}`, { event: 'relay.enroll_failed', err });
    sendJson(res, 502, { ok: false, reason: 'enroll-failed', message });
  }
}

/** What a print route knows about its job by the time it answers. Filled in as it goes. */
interface PrintAnswerContext {
  job_id?: string;
  printer_id?: string;
  job?: JobRecord;
  /** Test prints only: which sample went out (`receipt` / `kitchen` / `label`) and its banner. */
  doc?: string;
  station?: string;
}

/**
 * `sendJson`, plus one line saying how a print request ended.
 *
 * These routes answered the POS and logged nothing of their own, so a ticket the POS reported as
 * failed could only be matched up through the queue's lines — and a request refused before it
 * reached the queue (a bad body, an unknown printer) left no trace at all.
 *
 * Successes are debug: the queue already logs every print, and a busy venue does not need two
 * lines per ticket. Refusals are info, failures warn.
 */
function printResponder(res: ServerResponse, route: string, ctx: PrintAnswerContext) {
  const startedAt = Date.now();
  return (status: number, payload: Record<string, unknown>): void => {
    const job = ctx.job;
    const fields = {
      route, status,
      job_id: job?.job_id ?? ctx.job_id,
      printer_id: job?.printer.id ?? ctx.printer_id,
      attempts: job?.attempts,
      reason: payload.reason,
      printed_certainty: payload.printed_certainty,
      deduplicated: payload.deduplicated,
      doc: ctx.doc,
      station: ctx.station,
      duration_ms: Date.now() - startedAt,
    };
    if (status >= 400 && status < 500) {
      log.info(`print: ${route} refused (${String(payload.reason)})`, {
        event: 'print.rejected', ...fields, errors: payload.errors,
      });
    } else if (status >= 500) {
      log.warn(`print: ${route} failed — ${String(payload.reason)}${fields.job_id ? ` (job ${fields.job_id})` : ''}`, {
        event: route === '/printers/:id/test' ? 'print.test.result' : 'print.sync.result', ...fields,
      });
    } else if (route === '/printers/:id/test') {
      /*
       * Info, not debug, for a test print that came out. Someone pressed a button and is holding
       * the paper; the venue log is how support later tells WHICH slip that was. Without it a
       * test page reads as a bare 980-byte job — which is how a kitchen printer's test slip was
       * once mistaken for a misrouted customer receipt.
       */
      log.info(`print: test ${fields.doc ?? ''} slip printed on ${fields.printer_id}${fields.station ? ` (${fields.station})` : ''}`, {
        event: 'print.test.result', ...fields,
      });
    } else {
      log.debug(`print: ${route} answered ${status}`, { event: 'print.sync.result', ...fields });
    }
    sendJson(res, status, payload);
  };
}

/**
 * The failover fields of a `/print` answer (KITCHEN_FAILOVER_CONTRACT.md §4.1). Empty for a job
 * that had no backup, so such an answer is byte-for-byte what it was before failover existed.
 */
function failoverAnswer(job: JobRecord | undefined): Record<string, unknown> {
  if (!job) return {};
  const result = job.result;
  const several = (job.targets?.length ?? 0) >= 2;
  if (!several && result?.failed_over === undefined) return {};
  const printedOn = job.printed_on ?? result?.printed_on;
  const used = job.printer_id_used ?? result?.printer_id_used;
  const address = printedOn && several ? targetAddress(job.printer) : undefined;
  return {
    ...(printedOn ? { printed_on: printedOn } : {}),
    ...(used ? { printer_id_used: used } : {}),
    ...(address ? { target_used: address } : {}),
    failed_over: job.failed_over ?? result?.failed_over ?? false,
    ...(job.attempt_log ? { attempt_log: job.attempt_log } : {}),
  };
}

async function handleLegacyPrint(res: ServerResponse, body: unknown): Promise<void> {
  const ctx: PrintAnswerContext = {};
  const answer = printResponder(res, '/print', ctx);
  const raw = (body ?? {}) as Record<string, unknown>;
  if (typeof raw.payload_base64 !== 'string') {
    answer(400, { ok: false, reason: 'invalid-body' });
    return;
  }

  /*
   * `printer_id` names a printer in the registry instead of a socket, and is the ONLY way this
   * synchronous route can reach a USB or serial printer — one wired to this machine has no
   * address to dial, so the `ip`/`port` form cannot express it at all. `prepare()` has resolved
   * ids since the queue landed; the route simply never offered the field, which left the POS
   * able to SEE such a printer in the registry and unable to print to it.
   *
   * The address form below is untouched: it is what every terminal in the field speaks, and a
   * client that sends both gets the id, matching `prepare()`'s own resolution order.
   */
  const printerId = typeof raw.printer_id === 'string' ? raw.printer_id.trim() : '';
  if (!printerId && (!isDialableTarget(raw.ip) || !isValidPort(raw.port))) {
    answer(400, { ok: false, reason: 'invalid-body' });
    return;
  }
  if (!printerId && !isAllowedAdHocTarget(raw.ip as string, raw.port as number)) {
    answer(400, PORT_NOT_ALLOWED);
    return;
  }

  /*
   * An optional idempotency handle, and the one thing this route was missing.
   *
   * The CLOUD path has been idempotent since it existed — the server dedupes on
   * `client_job_id`, so a retried POST resolves to the same job. The local path, which is what
   * every desktop till actually uses, had nothing: a double-tapped button or a `fetch` the
   * browser retried was simply a second bill in the customer's hand.
   *
   * Almost none of the machinery is new. `queue().submit()` has kept a 500-entry ring of
   * settled job ids since the queue landed, and answers a repeat from that ring by replaying
   * the first outcome instead of printing — this route just never passed an id for it to
   * remember. The id is validated here rather than at `submit()`, which throws on a bad one, so
   * a client typo is a plain 400 instead of a 500.
   */
  const jobId = typeof raw.job_id === 'string' ? raw.job_id.trim() : '';
  if (jobId) ctx.job_id = jobId;
  if (jobId && !isSafeJobId(jobId)) {
    answer(400, { ok: false, reason: 'invalid-job-id' });
    return;
  }

  // Backup printers (KITCHEN_FAILOVER_CONTRACT.md §4.1). A malformed field is a 400; an entry that
  // is well-formed but unusable is dropped inside `prepare` with a log line.
  const fallback = parseFallback(raw.fallback);
  if (!fallback.ok) {
    answer(400, { ok: false, reason: 'invalid-body', errors: [fallback.error] });
    return;
  }

  const fallbackEntries = permitFallbackTargets(fallback.entries, '/print');
  const prepared = prepare(
    printerId
      ? { printer_id: printerId, payload_base64: raw.payload_base64, fallback: fallbackEntries }
      : { target: { ip: raw.ip as string, port: raw.port as number }, payload_base64: raw.payload_base64, fallback: fallbackEntries }
  );
  if (!prepared.ok) {
    answer(prepared.status === 413 ? 413 : 400, { ok: false, reason: prepared.reason, errors: prepared.errors });
    return;
  }

  // Not persisted, and retried only while this caller is still waiting: it holds a socket open
  // and owns the retry policy beyond that. Spooling it would mean a job the client already gave
  // up on printing later anyway.
  ctx.printer_id = prepared.printer.id;
  const submission = queue().submit({
    ...(jobId ? { job_id: jobId } : {}),
    source: 'local', printer: prepared.printer, payload: prepared.payload,
    persistent: false,
    retryable: SYNC_RETRY_WINDOW_MS > 0,
    retry_window_ms: SYNC_RETRY_WINDOW_MS,
    connect_window_ms: SYNC_CONNECT_WINDOW_MS,
    connect_stagger_ms: SYNC_CONNECT_STAGGER_MS,
    /*
     * With a backup the primary gets ONE attempt (contract §4.1), and the connect window is
     * shared between the targets (`sendOptionsFor`): a primary that refuses hands the backup
     * nearly all 7 s, one that never answers is cut at ~3.5 s and the backup gets the rest. The
     * retry window then only applies to the backup.
     */
    ...(prepared.fallbacks.length > 0
      ? { fallbacks: prepared.fallbacks.map((f) => ({ printer: f.printer, payload: f.payload })), quick_try: 1 }
      : {}),
  });
  ctx.job = submission.job;

  // A replay: this id has printed (or provably failed) before. Answer with the FIRST outcome and
  // print nothing. Returning the recorded result rather than a fresh `{ok:true}` matters — a
  // retry of a job that failed must still read as a failure.
  if (submission.deduplicated && submission.job.result) {
    const prior = submission.job.result;
    if (prior.ok) {
      answer(200, { ok: true, deduplicated: true, ...failoverAnswer(submission.job) });
    } else {
      answer(502, {
        ok: false,
        reason: prior.reason === 'connect-timeout' ? 'timeout' : prior.reason,
        printed_certainty: prior.printed_certainty,
        detail: prior.detail,
        deduplicated: true,
        ...failoverAnswer(submission.job),
      });
    }
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), SYNC_PRINT_TIMEOUT_MS);
    timer.unref();
  });
  const outcome = await Promise.race([submission.settled, deadline]);
  clearTimeout(timer);

  if (outcome === 'timeout') {
    // Cancel tells us whether it ever started. That is the difference between an honest "nothing
    // printed" and a claim that could hand the customer a second receipt on the client's retry.
    const neverStarted = queue().cancel(submission.job.job_id);
    answer(502, {
      ok: false,
      reason: 'timeout',
      printed_certainty: neverStarted ? 'none' : 'unknown',
      detail: neverStarted
        ? `the printer queue did not reach this job within ${SYNC_PRINT_TIMEOUT_MS}ms`
        : `the job was still printing after ${SYNC_PRINT_TIMEOUT_MS}ms`,
      ...failoverAnswer(submission.job),
    });
    return;
  }

  if (outcome.result?.ok) {
    answer(200, { ok: true, ...failoverAnswer(outcome) });
    return;
  }

  // `timeout` is kept as an alias for the connect case so terminals older than 1.3 keep
  // reading the reason they were written against; the richer classification is additive.
  answer(502, {
    ok: false,
    reason: outcome.result?.reason === 'connect-timeout' ? 'timeout' : outcome.result?.reason,
    printed_certainty: outcome.result?.printed_certainty,
    detail: outcome.result?.detail,
    ...failoverAnswer(outcome),
  });
}

async function handleSubmitJob(res: ServerResponse, body: unknown): Promise<void> {
  const raw = (body ?? {}) as Record<string, unknown>;
  const ctx: PrintAnswerContext = { job_id: typeof raw.job_id === 'string' ? raw.job_id : undefined };
  const answer = printResponder(res, '/jobs', ctx);

  // `target` accepts the same `{ip, port}` the legacy route takes, so a client can move to /jobs
  // without also having to learn the registry.
  let target: { ip: string; port: number } | undefined;
  if (raw.target !== undefined) {
    const parsed = targetFrom((raw.target as Record<string, unknown>)?.ip, (raw.target as Record<string, unknown>)?.port);
    if (!parsed) {
      answer(400, { ok: false, reason: 'invalid-body', errors: ['target must be { ip, port? } with a private IPv4 address'] });
      return;
    }
    if (!isAllowedAdHocTarget(parsed.ip, parsed.port)) {
      answer(400, PORT_NOT_ALLOWED);
      return;
    }
    target = parsed;
  }

  // Checked here so the caller gets a plain 400 naming the field, rather than the queue's throw.
  // The id ends up as a spool filename, which is why it is constrained at all.
  if (typeof raw.job_id === 'string' && raw.job_id.trim() && !isSafeJobId(raw.job_id.trim())) {
    answer(400, {
      ok: false,
      reason: 'invalid-body',
      errors: ['job_id may contain only letters, digits, dot, dash and underscore, and cannot start with a dot'],
    });
    return;
  }

  const fallback = parseFallback(raw.fallback);
  if (!fallback.ok) {
    answer(400, { ok: false, reason: 'invalid-body', errors: [fallback.error] });
    return;
  }

  const request: JobRequest = {
    fallback: permitFallbackTargets(fallback.entries, '/jobs'),
    job_id: typeof raw.job_id === 'string' ? raw.job_id : undefined,
    printer_id: typeof raw.printer_id === 'string' ? raw.printer_id : undefined,
    target,
    copies: typeof raw.copies === 'number' ? raw.copies : undefined,
    ttl_s: typeof raw.ttl_s === 'number' ? raw.ttl_s : undefined,
    payload_base64: typeof raw.payload_base64 === 'string' ? raw.payload_base64 : undefined,
    receipt: raw.receipt,
    label: raw.label,
  };

  const prepared = prepare(request);
  if (!prepared.ok) {
    answer(prepared.status, { ok: false, reason: prepared.reason, errors: prepared.errors });
    return;
  }

  let submission: ReturnType<ReturnType<typeof queue>['submit']>;
  try {
    submission = queue().submit({
      job_id: prepared.job_id,
      source: 'local',
      printer: prepared.printer,
      payload: prepared.payload,
      copies: prepared.copies,
      ttl_s: prepared.ttl_s,
      ...(prepared.fallbacks.length > 0
        ? { fallbacks: prepared.fallbacks.map((f) => ({ printer: f.printer, payload: f.payload })) }
        : {}),
      // 202 below means "this will survive a crash". If the spool cannot be written, say so
      // rather than accept a job that a restart would silently lose.
      requireDurable: true,
    });
  } catch (err) {
    if (err instanceof SpoolWriteError) {
      // Nothing was queued and nothing was sent, so the caller keeps the job and may retry.
      log.error(`jobs: refused ${prepared.job_id ?? 'a job'} — the spool is not writable (${err.message})`, {
        event: 'jobs.spool_unwritable', job_id: prepared.job_id, err,
      });
      answer(507, {
        ok: false,
        reason: 'spool-write-failed',
        printed_certainty: 'none',
        detail: 'this computer could not store the job (disk full or read-only?)',
      });
      return;
    }
    throw err;
  }

  // 202: accepted, not printed. A caller that needs the outcome polls `GET /jobs/:id`, or uses the
  // synchronous `/print` route instead.
  sendJson(res, 202, {
    ok: true,
    job: describeJob(submission.job),
    deduplicated: submission.deduplicated,
  });
}

/** Longest `station` a test print accepts. The banner keeps 20 characters of it; this only bounds junk. */
const TEST_STATION_MAX = 24;

/**
 * The optional body of `POST /printers/:id/test`: `{ doc?: 'receipt' | 'kitchen', station? }`.
 *
 * Optional end to end: the bridge dashboard and every POS before this sends no body, and gets the
 * slip `resolveSample` infers from the registry (role, else bills printer vs any other). A POS
 * that knows the printer is bound to a kitchen station says so, which also names the station on
 * the banner. Anything malformed is a 400 rather than a guess — a typo in `doc` printing a
 * receipt is the bug this exists to remove.
 */
export function parseTestPrintBody(value: unknown): { request: SampleRequest; errors: string[] } {
  if (value === undefined || value === null) return { request: {}, errors: [] };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { request: {}, errors: ['body must be a JSON object'] };
  }
  const raw = value as Record<string, unknown>;
  const errors: string[] = [];
  const request: SampleRequest = {};
  if (raw.doc !== undefined && raw.doc !== null) {
    if (typeof raw.doc === 'string' && (SAMPLE_DOCS as readonly string[]).includes(raw.doc)) {
      request.doc = raw.doc as SampleRequest['doc'];
    } else {
      errors.push(`doc must be one of ${SAMPLE_DOCS.join(', ')}`);
    }
  }
  if (raw.station !== undefined && raw.station !== null) {
    if (typeof raw.station === 'string' && raw.station.length <= TEST_STATION_MAX) {
      request.station = raw.station;
    } else {
      errors.push(`station must be a string of at most ${TEST_STATION_MAX} characters`);
    }
  }
  return { request, errors };
}

async function handleTestPrint(res: ServerResponse, printerId: string, body: unknown): Promise<void> {
  const ctx: PrintAnswerContext = { printer_id: printerId };
  const answer = printResponder(res, '/printers/:id/test', ctx);
  const parsed = parseTestPrintBody(body);
  if (parsed.errors.length > 0) {
    answer(400, { ok: false, reason: 'invalid-body', errors: parsed.errors });
    return;
  }
  const registry = loadRegistry();
  const printer = findPrinter(registry, printerId);
  if (!printer) {
    answer(404, { ok: false, reason: 'unknown-printer' });
    return;
  }

  const context = { mainReceiptPrinterId: defaultPrinter(registry, 'receipt')?.id ?? null };
  const chosen = resolveSample(printer, parsed.request, context);
  ctx.doc = chosen.doc;
  if (chosen.station) ctx.station = chosen.station;
  const document = sampleFor(printer, parsed.request, context);
  let payload: Buffer;
  try {
    payload = render(document, printer);
  } catch (err) {
    answer(422, {
      ok: false,
      reason: 'render-failed',
      errors: err instanceof Error && 'errors' in err ? (err as { errors: string[] }).errors : [String(err)],
    });
    return;
  }

  /*
   * A test print is something a person is standing in front of, waiting for.
   *
   * `ttl_s: 60` plus a retryable job means `withinDeadline` keeps trying for the whole minute, and
   * this used to `await submission.settled` with no deadline of its own — so pressing "Test print"
   * on a printer that was switched off held the HTTP request open for sixty seconds. The status
   * page has no fetch timeout either, which turned that into a page that stopped updating until
   * it was reloaded. `handleLegacyPrint` has always raced a deadline; this does the same, and
   * cancels afterwards so the answer about whether anything printed is an honest one.
   */
  const submission = queue().submit({ source: 'local', printer, payload, ttl_s: TEST_PRINT_TIMEOUT_MS / 1000 });
  ctx.job = submission.job;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), TEST_PRINT_TIMEOUT_MS);
    timer.unref();
  });
  const outcome = await Promise.race([submission.settled, deadline]);
  clearTimeout(timer);

  if (outcome === 'timeout') {
    const neverStarted = queue().cancel(submission.job.job_id);
    answer(502, {
      ok: false,
      reason: 'timeout',
      job: describeJob(queue().get(submission.job.job_id) ?? submission.job),
      printed_certainty: neverStarted ? 'none' : 'unknown',
      detail: neverStarted
        ? `the printer did not accept the test slip within ${TEST_PRINT_TIMEOUT_MS}ms`
        : `the test slip was still printing after ${TEST_PRINT_TIMEOUT_MS}ms`,
    });
    return;
  }

  // `sample` says which slip went out, so a caller can name it ("kitchen test ticket sent").
  answer(outcome.result?.ok ? 200 : 502, { ok: outcome.result?.ok === true, sample: chosen, job: describeJob(outcome) });
}

/**
 * Ask a printer what it is.
 *
 * Network only, and that is a property of the transports rather than an omission: a print spooler
 * is one-way by construction, so there is no channel to read a reply on. Both probes are chosen to
 * be harmless — `GS I` and `~HI` are status queries, not print commands — but a probe in the wrong
 * language still prints its own three or four characters, which is why nothing calls this
 * automatically.
 */
async function handleIdentify(res: ServerResponse, printerId: string): Promise<void> {
  const printer = findPrinter(loadRegistry(), printerId);
  if (!printer) {
    sendJson(res, 404, { ok: false, reason: 'unknown-printer' });
    return;
  }
  const driver = driverFor(printer.transport);
  if (!driver.query) {
    sendJson(res, 501, {
      ok: false,
      reason: 'not-supported',
      detail: `the ${printer.transport} transport is one-way — a printer behind a spooler cannot answer a query`,
    });
    return;
  }

  // `GS I 67` asks an ESC/POS printer for its firmware id; `~HI` asks a ZPL printer for its host
  // identification. Sent one after the other, with the reply attributed to whichever answered.
  const escpos = await driver.query(printer, Buffer.from([0x1d, 0x49, 67]), IDENTIFY_TIMEOUT_MS);
  const zpl = escpos ? null : await driver.query(printer, Buffer.from('~HI\r\n', 'ascii'), IDENTIFY_TIMEOUT_MS);

  sendJson(res, 200, {
    ok: true,
    printer_id: printer.id,
    configured_language: printer.language,
    detected_language: escpos ? 'escpos' : zpl ? 'zpl' : null,
    reply: (escpos ?? zpl)?.toString('latin1').replace(/[^\x20-\x7e]/g, '.') ?? null,
    detail: escpos || zpl ? undefined : 'the printer did not answer either query — many models never reply',
  });
}

function handlePutPrinters(res: ServerResponse, body: unknown): void {
  // Strict about the serial device: this is the network-facing way in, and an unvalidated path
  // here is what let a request name any file for a print job to overwrite.
  const { registry, errors } = parseRegistry(body, { strictDevice: true, strict: true });
  if (errors.length > 0) {
    // Every problem at once. A registry is edited whole, so reporting the first mistake only turns
    // one round trip into four.
    sendJson(res, 400, { ok: false, reason: 'invalid-registry', errors });
    return;
  }
  try {
    saveRegistry(registry);
  } catch (err) {
    sendJson(res, 500, { ok: false, reason: 'write-failed', detail: err instanceof Error ? err.message : String(err) });
    return;
  }
  // Saving the printer list is how an operator says "try the status readback again".
  queue().readback.clear();
  log.info(`registry: saved ${registry.printers.length} printer(s)`, {
    event: 'registry.saved', printers: registry.printers.length,
  });
  sendJson(res, 200, { ok: true, ...registry });
}

/* ------------------------------------------------------------------ maintenance */

/**
 * Everything the maintenance card needs, plus a confirmation it can spend on one action.
 *
 * The token is minted on every read rather than on demand because the page fetches this
 * immediately before it submits — that ordering, not a longer lifetime, is what keeps a
 * confirmation fresh. Several stay live at once so the ten-second poll cannot invalidate the one
 * an operator is about to use.
 */
async function handleServiceReport(res: ServerResponse): Promise<void> {
  const report = await serviceReport();
  sendJson(res, 200, {
    ok: true,
    service: report,
    // The page compares this against a later /health to tell "our bridge came back" from
    // "something else is answering on the port". See svcWaitForNewPid in page-service.ts.
    pid: process.pid,
    reboot: rebootPending(),
    busy: currentAction(),
    default_reboot_delay_s: DEFAULT_REBOOT_DELAY_SECONDS,
    ...issueConfirmToken(),
  });
}

/**
 * What "clear cache" would actually remove, itemised.
 *
 * Shown before anything is pressed because one of the four items — the dedup ring — can cause a
 * second bill to print, and a single button labelled "clear cache" cannot say that.
 */
function handleServiceCache(res: ServerResponse): void {
  const cache = queue().cacheSizes();
  const logs = logFileInfo();
  sendJson(res, 200, {
    ok: true,
    cache: { ...cache, logs: { count: logs.files.length, bytes: logs.bytes, path: logs.path } },
    state_dir: stateDir(),
    // Named so the panel can promise, in one line, exactly what it will not touch.
    never_touched: [registryPath(), statePath()],
  });
}

/**
 * One shape for every mutating action: spend the confirmation, take the lock, run, answer.
 *
 * The lock is released in a `finally` even for restart and uninstall, where the process is on its
 * way out anyway — an action that failed before scheduling anything must not leave the card
 * permanently reporting "busy".
 */
async function runServiceAction(
  res: ServerResponse,
  name: string,
  body: Record<string, unknown>,
  run: () => Promise<ActionOutcome> | ActionOutcome,
  successStatus = 202
): Promise<void> {
  if (!consumeConfirmToken(body.confirm)) {
    sendJson(res, 403, { ok: false, reason: 'confirm-required' });
    return;
  }
  if (!beginAction(name)) {
    sendJson(res, 409, { ok: false, reason: 'busy', busy: currentAction() });
    return;
  }
  try {
    const outcome = await run();
    log.warn(`service: ${name} ${outcome.ok ? 'accepted' : 'refused'}`, {
      event: `service.${name}.result`, ok: outcome.ok, reason: outcome.reason,
    });
    sendJson(res, outcome.ok ? successStatus : 409, outcome);
  } finally {
    endAction();
  }
}

const UNINSTALL_SCOPES: UninstallScope[] = ['autostart', 'files', 'everything'];

function uninstallScope(value: unknown): UninstallScope | null {
  return UNINSTALL_SCOPES.includes(value as UninstallScope) ? (value as UninstallScope) : null;
}

/* ------------------------------------------------------------------------------ the server */

/**
 * One debug line per request: method, path (never the query), status and time taken.
 *
 * Off at the default level, so it costs a venue nothing until someone turns debug on to find out
 * what the POS is actually sending. `/health` and `/status` are left out: the POS and the status
 * page poll them every few seconds, and they would drown everything else.
 */
function accessLog(req: IncomingMessage, res: ServerResponse): void {
  const path = (req.url ?? '/').split('?')[0] ?? '/';
  if (req.method === 'GET' && (path === '/health' || path === '/status')) return;
  const startedAt = Date.now();
  res.once('finish', () => {
    const remote = req.socket.remoteAddress ?? '';
    log.debug(`http: ${req.method} ${path} ${res.statusCode} in ${Date.now() - startedAt}ms`, {
      event: 'http.request', method: req.method, path, status: res.statusCode,
      duration_ms: Date.now() - startedAt,
      remote: /^(::1|127\.|::ffff:127\.)/.test(remote) ? 'loopback' : 'lan',
    });
  });
}

export function createBridgeServer(): Server {
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    withCors(req, res);
    accessLog(req, res);

    /*
     * `req.url` is a request target — always a path — but `new URL(target, base)` does not know
     * that and resolves it as a reference against the base. So `//print` parses as the HOST
     * `print` with the path `/`, and a bare `//` is not a valid URL at all and THROWS. Thrown
     * synchronously from a request listener that is an uncaughtException, which stops the
     * process: one unauthenticated `GET //` from anywhere on the venue LAN took the bridge down,
     * because this runs before the token check.
     *
     * Not hypothetical either. The POS terminal builds bridge URLs by concatenation, and its own
     * `normalizeBase` exists because a stored `http://host:9200/` was producing `…9200//print`.
     *
     * Interpolating the target after the authority is what pins it to the path: `new URL` has
     * already consumed the host by the time it reads a slash. The try/catch still stands, because
     * a proxy may send an absolute-form target and nothing here should die on a malformed one.
     */
    const target = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(`http://bridge.local${target.startsWith('/') ? '' : '/'}${target}`);
    } catch {
      sendJson(res, 400, { ok: false, reason: 'invalid-request-target' });
      return;
    }
    // Neither a repeated slash nor a trailing one may change the route: half the clients in this
    // fleet build URLs by concatenation and the other half do not.
    const path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    const segments = path.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    // `/health` stays open even when a token is set: the POS uses it to tell "the bridge is
    // down" from "the bridge is up but this terminal has the wrong token", and it discloses
    // nothing an attacker on the same LAN could not learn by scanning.
    //
    // The root page is open for the same reason, one step further along: it is static markup with
    // no venue data in it, and every value it displays comes from the routes below that ARE
    // guarded. Guarding the page itself would only mean an operator who opened the bridge in a
    // browser saw a bare JSON 401 instead of the sentence telling them it wants a token.
    const isPageRequest =
      (method === 'GET' || method === 'HEAD') && (path === '/' || path === '/index.html');
    // `/enroll` skips the token gate because it is the route that EXISTS to obtain a credential:
    // a bridge being paired for the first time has none, and the person pasting the code is
    // standing at the machine. Loopback is its gate instead, checked first and unconditionally
    // so no later edit to the POST block below can widen it by accident.
    //
    // `/pairing` and `/pairing/restart` are open to the same degree and gated the same way, for
    // a sharper version of the same reason: `/pairing` DISPLAYS a live pairing code. Anyone who
    // can read it can claim this computer into their own organisation, so serving it to the
    // venue wifi would hand over the shop's printers to whoever asked first. Loopback is the
    // boundary, exactly as it is for `/enroll`.
    const isPairingPath =
      path === '/pairing' || path === '/pairing/restart' || path === '/pairing/handoff' || path === '/pairing/lan';
    const openToAnyone =
      path === '/health' || path === '/enroll' || isPairingPath || isPageRequest;
    if ((path === '/enroll' || isPairingPath) && method !== 'OPTIONS') {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, reason: 'not-loopback' });
        return;
      }
      const refused = gatePairingRequest(req);
      if (refused) {
        log.warn(`pairing: refused ${method} ${path} (${refused.reason})`, {
          event: 'pairing.refused', reason: refused.reason, origin: req.headers.origin, host: req.headers.host,
        });
        sendJson(res, refused.status, { ok: false, reason: refused.reason });
        return;
      }
    }

    /*
     * `/service/*` — restart, autostart, uninstall, reboot, clear cache.
     *
     * Gated BEFORE the token check so a cross-origin attempt is answered 403 rather than 401:
     * the two mean different things to the page, and only one of them is worth asking an
     * operator for a token about.
     *
     * `/service` is deliberately NOT in `openToAnyone` above. Where a bridge is configured with
     * PRINT_BRIDGE_TOKEN, this family needs it like every other guarded route — the gate here is
     * additional to that, never instead of it.
     */
    const isServicePath = path === '/service' || path.startsWith('/service/');
    if (isServicePath) {
      withoutCors(res);
      if (method === 'OPTIONS') {
        // Our own page is same-origin and never preflights. Anything that does is by definition
        // another origin asking permission to reboot this computer.
        sendJson(res, 403, { ok: false, reason: 'preflight-refused' });
        return;
      }
      const failure = gateServiceRequest(req, { loopback: isLoopbackRequest(req) });
      if (failure) {
        log.warn(`service: refused ${method} ${path} (${failure.reason})`, {
          event: 'service.refused', reason: failure.reason, remote: req.socket.remoteAddress,
        });
        sendJson(res, failure.status, { ok: false, reason: failure.reason });
        return;
      }
    }
    // A browser page from a foreign origin may not drive anything here, whatever the token says:
    // it is answered before the token check, preflight included, so a cross-site page learns
    // nothing and no print job is ever created for it. `/health` and the page stay open (no CORS
    // grant, so a foreign page still cannot read them); `/enroll`, `/pairing*` and `/service*`
    // keep their own, stricter loopback gates above.
    if (!openToAnyone && !isServicePath && originVerdict(req) === 'refused') {
      log.warn(`http: refused ${method} ${path} from origin ${String(req.headers.origin)}`, {
        event: 'http.origin_refused', method, path, origin: req.headers.origin,
      });
      sendJson(res, 403, { ok: false, reason: 'origin-not-allowed' });
      return;
    }
    if (!openToAnyone && method !== 'OPTIONS' && !isAuthorized(req)) {
      sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Typing the address the installer printed is the most likely thing anyone ever does with
    // this process. Answering that with `{"ok":false,"reason":"not-found"}` reads as "the thing I
    // just installed is broken".
    // HEAD as well as GET: `curl -I` and every uptime monitor ever pointed at a service aim at
    // its root. Node suppresses the body on a HEAD itself, so the headers stay honest.
    if (isPageRequest) {
      sendHtml(res, INDEX_HTML);
      return;
    }

    /*
     * What the pairing screen renders, and the one control on it.
     *
     * The QR is built here rather than in the browser because the page has a
     * `script-src 'unsafe-inline'` CSP with no room for a bundled encoder, and because the code
     * must never be reconstructed client-side from something weaker than the code itself.
     */
    if (path === '/pairing' && (method === 'GET' || method === 'HEAD')) {
      const snapshot = pairingSnapshot();
      const state = loadState();
      sendJson(res, 200, {
        ok: true,
        ...snapshot,
        // Both are needed to tell the three screens apart: a bridge with a credential whose
        // relay is refused shows "removed", one with no credential at all shows a code, and one
        // that is simply offline shows neither.
        has_credential: Boolean(state.token),
        // Additive, and absent unless `pairing_over_lan` is on: the code a terminal types to pair
        // this computer over the shop network. Loopback only, like the rest of this route.
        ...(activeLanPairing() ? { lan: activeLanPairing()?.localSnapshot() } : {}),
        relay: relayStatus(),
        qr_svg: snapshot.code ? qrSvg(snapshot.code, 320) : null,
      });
      return;
    }

    /*
     * The one-computer hand-off: send this browser to the till with the code already on it.
     *
     * This is the whole answer to a machine that runs BOTH the POS and this bridge. There is no
     * second device to scan the code with, and the till cannot ask this process for it either —
     * a page on `https://pos.hankha.la` can never `fetch` `http://localhost:9200`. A top-level
     * navigation can, in both directions, so one redirect serves both entry points: the button
     * on this bridge's own screen, and the "Pair this computer" button in the till's wizard.
     *
     * Loopback-gated with the rest of `/pairing/*`, and for the sharpest version of that reason
     * — the code travels in a `Location` header. It grants nothing new: `/pairing` already
     * hands the same code to anything that can reach loopback.
     *
     * Every blocked case redirects to this bridge's own page rather than inventing an error
     * screen. That page is already live, already in five languages, and already says which of
     * the three things is happening — no code minted yet, no till address configured, or
     * already paired. A bespoke page here would be a fourth place to keep those sentences.
     */
    if (path === '/pairing/handoff' && method === 'GET') {
      const target = pairingHandoffTarget();
      const location = 'url' in target ? target.url : '/';
      if (!('url' in target)) {
        log.info(`pairing: hand-off unavailable (${target.blocked})`, {
          event: 'pairing.handoff_blocked',
          reason: target.blocked,
        });
      }
      // `no-store` is load-bearing: a cached redirect would keep sending an operator to a code
      // that has since been renewed or spent, and the till would call it invalid.
      res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // "Get a new code" — the escape hatch for a bridge the server has stopped accepting. It
    // deliberately does NOT clear the existing token; see `restartPairing`.
    if (path === '/pairing/restart' && method === 'POST') {
      restartPairing();
      sendJson(res, 202, { ok: true });
      return;
    }

    // HEAD as well as GET, for the same reason the root page accepts it: `curl -I` and every
    // uptime monitor aim at a URL with HEAD, and this — not `/` — is the endpoint they are told
    // to watch. Node suppresses the body on a HEAD itself, so the headers stay honest.
    if ((method === 'GET' || method === 'HEAD') && path === '/health') {
      // `ok` stays first and unchanged: older terminals only look at that. Everything after
      // it is additive — a terminal predating any of these fields simply ignores them.
      //
      // The host/platform/uptime block exists because this process is invisible once it is a
      // launchd daemon or a scheduled task: the POS settings screen is the only place an
      // operator can see WHICH machine is answering, which is the difference between "the
      // bridge is fine" and "the bridge is fine, but it's the one on the office PC".
      //
      // Deliberately does NOT probe printers. This is the endpoint the POS polls, so it must stay
      // a memory read — `/status` is where the expensive question lives.
      const interfaces = localInterfaces();
      const registry = loadRegistry();
      sendJson(res, 200, {
        ok: true,
        service: BRIDGE_SERVICE,
        version: BRIDGE_VERSION,
        interfaces,
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        pid: process.pid,
        uptime_s: Math.round(process.uptime()),
        // Containerised without host networking: printing still works, but a scan sweeps the
        // container bridge and the interfaces above would make the POS claim the printer is on
        // a different network. Saying so is the difference between a confusing UI and an
        // honest one.
        net_warning: containerSuspect(interfaces) ? 'container-suspect' : null,
        // Lets the terminal prompt for a token instead of showing a bare 401, which otherwise
        // reads to an operator as "the bridge is broken".
        auth_required: bridgeToken().length > 0,
        relay: relayStatus(),
        printers: registry.printers.length,
        queue: queue().pending(),
        // Additive: what this Bridge understands beyond the base contract. `fallback-v1` = `/print`,
        // `/jobs` and the LAN API take backup printers and fail over (KITCHEN_FAILOVER_CONTRACT.md).
        features: ['fallback-v1'],
        // Additive (1.15.1): healthy | cloud_offline | recovering | degraded, and the evidence for
        // it — when it started, why the last run ended, whether the cloud link is being repaired,
        // which printers are not answering, when paper last came out. Memory reads only.
        ...healthFields(),
      });
      return;
    }

    if (method === 'GET' && path === '/status') {
      runRoute(res, async () => {
        const interfaces = localInterfaces();
        sendJson(res, 200, {
          ok: true,
          service: BRIDGE_SERVICE,
          version: BRIDGE_VERSION,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          pid: process.pid,
          uptime_s: Math.round(process.uptime()),
          interfaces,
          net_warning: containerSuspect(interfaces) ? 'container-suspect' : null,
          auth_required: bridgeToken().length > 0,
          relay: relayStatus(),
          transports: transportAvailability(),
          // Where printers.json actually lives. The status page used to tell an operator to run
          // `--list-printers` to find this out — a CLI round trip for a string this process has
          // in hand, on a machine where the binary is not on PATH after the macOS installer.
          //
          // On /status rather than /health deliberately: /health is unauthenticated and reachable
          // from the whole venue LAN, and on macOS this path contains the account name.
          registry_path: registryPath(),
          printers: await printerStatuses(url.searchParams.get('probe') === '1'),
          queue: { pending: queue().pending(), ...queue().depth() },
          // Memory, loop lag, relay timings and stalled timers, as the periodic `diag.snapshot`
          // log line reports them — readable here without anyone opening the log file.
          diagnostics: collectSnapshot(),
        });
      });
      return;
    }

    if (method === 'GET' && path === '/service') {
      runRoute(res, () => handleServiceReport(res));
      return;
    }

    if (method === 'GET' && path === '/service/cache') {
      handleServiceCache(res);
      return;
    }

    if (method === 'GET' && path === '/printers') {
      sendJson(res, 200, { ok: true, ...loadRegistry() });
      return;
    }

    if (method === 'GET' && path === '/jobs') {
      sendJson(res, 200, {
        ok: true,
        queue: { pending: queue().pending(), ...queue().depth() },
        jobs: queue().list().map(describeJob),
      });
      return;
    }

    if (method === 'GET' && segments[0] === 'jobs' && segments.length === 2) {
      const job = queue().get(segments[1] ?? '');
      if (!job) {
        sendJson(res, 404, { ok: false, reason: 'not-found' });
        return;
      }
      sendJson(res, 200, { ok: true, job: describeJob(job) });
      return;
    }

    if (method !== 'POST' && method !== 'PUT') {
      sendJson(res, 404, { ok: false, reason: 'not-found' });
      return;
    }

    runRoute(res, async () => {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, reason: body.reason });
        return;
      }
      const value = body.value;
      const record = (value ?? {}) as Record<string, unknown>;

      if (method === 'POST' && path === '/enroll') {
        await handleEnroll(res, record);
        return;
      }

      /*
       * The three things somebody standing at this computer can do about pairing over the shop
       * network (M9). Loopback-gated above with the other `/pairing/*` routes, because each is a
       * statement that a person is physically here: opening a re-pair window on a paired Bridge,
       * and replacing the code (which also clears a lock-out). 404 while the feature is off.
       */
      if (method === 'POST' && path === '/pairing/lan') {
        const pairing = activeLanPairing();
        if (!pairing) {
          sendJson(res, 404, { ok: false, reason: 'lan-pairing-off' });
          return;
        }
        const action = record.action;
        if (action === 'allow_repair') pairing.allowRepair();
        else if (action === 'close_repair') pairing.closeRepair();
        else if (action === 'new_code') pairing.newCode();
        else {
          sendJson(res, 400, { ok: false, reason: 'invalid-body', detail: "action must be 'allow_repair', 'close_repair' or 'new_code'" });
          return;
        }
        sendJson(res, 200, { ok: true, lan: pairing.localSnapshot() });
        return;
      }

      if (method === 'POST' && path === '/probe') {
        const port = record.port ?? DEFAULT_PRINTER_PORT;
        if (!isDialableTarget(record.ip) || !isValidPort(port)) {
          sendJson(res, 400, { ok: false, reason: 'invalid-body' });
          return;
        }
        if (!isAllowedAdHocTarget(record.ip, port)) {
          sendJson(res, 400, PORT_NOT_ALLOWED);
          return;
        }
        sendJson(res, 200, { ok: true, ...(await tcpPing(record.ip, port, PROBE_TIMEOUT_MS)) });
        return;
      }

      if (method === 'POST' && path === '/scan') {
        const port = record.port ?? DEFAULT_PRINTER_PORT;
        if (!isValidPort(port)) {
          sendJson(res, 400, { ok: false, reason: 'invalid-body' });
          return;
        }
        // A sweep of the whole subnet on one port is a port scan; keep it to printer ports.
        if (!isAllowedPrinterPort(port)) {
          sendJson(res, 400, PORT_NOT_ALLOWED);
          return;
        }
        sendJson(res, 200, await runScan(port));
        return;
      }

      if (method === 'POST' && path === '/print') {
        await handleLegacyPrint(res, value);
        return;
      }

      if (method === 'POST' && path === '/jobs') {
        await handleSubmitJob(res, value);
        return;
      }

      if (method === 'POST' && segments[0] === 'jobs' && segments[2] === 'cancel' && segments.length === 3) {
        const jobId = segments[1] ?? '';
        /*
         * `cancel()` answers false for "unknown id", "already settled" and "currently printing"
         * alike, and its return value is load-bearing for `/print`'s printed_certainty — so the
         * distinction is drawn HERE rather than by changing it. Without this a typo'd id came
         * back as `already-printing-or-finished`, which tells a caller that a job it never
         * created is on the paper: the one answer that suppresses a retry.
         */
        if (!queue().get(jobId)) {
          sendJson(res, 404, { ok: false, reason: 'not-found' });
          return;
        }
        const cancelled = queue().cancel(jobId);
        sendJson(res, cancelled ? 200 : 409, {
          ok: cancelled,
          reason: cancelled ? undefined : 'already-printing-or-finished',
        });
        return;
      }

      if (method === 'POST' && path === '/service/restart') {
        await runServiceAction(res, 'restart', record, async () => restartService(await serviceReport()));
        return;
      }

      if (method === 'POST' && path === '/service/autostart') {
        await runServiceAction(res, 'autostart', record, async () => registerAutostart(await serviceReport()));
        return;
      }

      if (method === 'POST' && path === '/service/uninstall') {
        const scope = uninstallScope(record.scope);
        if (!scope) {
          sendJson(res, 400, { ok: false, reason: 'invalid-scope', allowed: UNINSTALL_SCOPES });
          return;
        }
        await runServiceAction(res, 'uninstall', record, async () =>
          uninstallService(await serviceReport(), scope)
        );
        return;
      }

      if (method === 'POST' && path === '/service/reboot') {
        const delay =
          typeof record.delay_s === 'number' && Number.isFinite(record.delay_s)
            ? record.delay_s
            : DEFAULT_REBOOT_DELAY_SECONDS;
        await runServiceAction(res, 'reboot', record, async () =>
          scheduleReboot(await serviceReport(), delay, record.force === true)
        );
        return;
      }

      /*
       * Cancel is exempt from nothing except the reboot's own "already scheduled" conflict — it
       * must stay reachable while a reboot is pending, which is the only moment it means
       * anything.
       */
      if (method === 'POST' && path === '/service/reboot/cancel') {
        await runServiceAction(
          res,
          'reboot-cancel',
          record,
          () => (cancelReboot() ? { ok: true } : { ok: false, reason: 'nothing-scheduled' }),
          200
        );
        return;
      }

      if (method === 'POST' && path === '/service/cache') {
        const items = Array.isArray(record.items) ? record.items.map(String) : [];
        await runServiceAction(
          res,
          'clear-cache',
          record,
          () => {
            const purged = queue().purge({
              spool: items.includes('spool'),
              history: items.includes('history'),
              settled: items.includes('settled'),
            });
            const logs = items.includes('logs') ? clearLogs() : { cleared: [], bytes: 0 };
            return { ok: true, purged, logs };
          },
          200
        );
        return;
      }

      if (method === 'POST' && path === '/discover') {
        const port = record.port === undefined ? DEFAULT_PRINTER_PORT : record.port;
        if (!isValidPort(port)) {
          sendJson(res, 400, { ok: false, reason: 'invalid-body' });
          return;
        }
        if (!isAllowedPrinterPort(port)) {
          sendJson(res, 400, PORT_NOT_ALLOWED);
          return;
        }
        sendJson(res, 200, await discoverAll({ network: record.network !== false, port }));
        return;
      }

      if (method === 'PUT' && path === '/printers') {
        handlePutPrinters(res, value);
        return;
      }

      if (method === 'POST' && segments[0] === 'printers' && segments.length === 3) {
        const printerId = segments[1] ?? '';
        if (segments[2] === 'test') {
          await handleTestPrint(res, printerId, value);
          return;
        }
        if (segments[2] === 'identify') {
          await handleIdentify(res, printerId);
          return;
        }
      }

      sendJson(res, 404, { ok: false, reason: 'not-found' });
    });
  };

  const tls = tlsOptions();
  return tls ? createTlsServer(tls, handler) : createServer(handler);
}

/** `state` + `health` for `/health`. A failure here must never take the liveness answer down with it. */
function healthFields(): { state?: string; health?: BridgeHealth } {
  try {
    const health = bridgeHealth();
    return { state: health.state, health };
  } catch {
    return {};
  }
}
