import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { localInterfaces } from './lan.js';
import { discoverAll } from './discovery.js';
import { ENROLL_CODE_HINT, isValidEnrollCode, normalizeEnrollCode } from './enroll-code.js';
import { registerStopper } from './lifecycle.js';
import { log } from './log.js';
import { diagIntervalMs, startDiagnostics } from './diagnostics.js';
import { keepWarmMs, startKeepWarm } from './keepwarm.js';
import { startLan, type LanHandle } from './lan-server.js';
import { enroll, isRelayRejected, isRelayRunning, isRelayStale, markRelayShutdown, relayDiagnostics, relayStatus, relayUrl, restartRelay, setHeartbeatHealth, startRelay, wakeRelay } from './relay.js';
import { createWatchdog, fileBackoffStore, softResetGraceMs, watchdogLimitMs, type Watchdog } from './watchdog.js';
import { bridgeAnswering, EXIT_ALREADY_RUNNING, EXIT_RESTART, healthHost, runSupervisorMain } from './supervisor.js';
import { selfCommand } from './self-exec.js';
import { beginRun, endRun } from './run-state.js';
import { bridgeHealth, registerHealthSources, supervisedBy } from './bridge-health.js';
import { onResume } from './power.js';
import { spawn } from 'node:child_process';
import { startPairing, stopPairing } from './pairing.js';
import { queue } from './queue.js';
import { defaultPrinter, findPrinter, loadRegistry, registryPath } from './registry.js';
import { render } from './render/index.js';
import { resolveSample, sampleFor } from './samples.js';
import { createBridgeServer, isTlsEnabled, parseTestPrintBody } from './server.js';
import { loadState, saveState, stateDir, statePath } from './identity.js';
import { warmTlsTrustStore } from './tls-warmup.js';
import { relayFetch } from './relay-fetch.js';
import { driverFor } from './transports/index.js';
import { BRIDGE_SERVICE, BRIDGE_VERSION, RUNTIME } from './version.js';
import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os';

const DEFAULT_PORT = 9200;
/**
 * Every interface by default — unchanged from the days when one bridge on a venue PC served
 * several tills. The installers override this to `127.0.0.1`, because a POS served over https
 * can only reach a bridge on loopback anyway (mixed content blocks every other address), so on
 * a real till there is nothing to gain from listening wider.
 */
const DEFAULT_HOST = '0.0.0.0';
/** How long a shutdown waits for the write that is already on the wire. */
const DRAIN_TIMEOUT_MS = 8000;

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  console.log(BRIDGE_VERSION);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(`${BRIDGE_SERVICE} v${BRIDGE_VERSION}

Sends POS print jobs to receipt and label printers over the network, a USB print queue, or a
serial/Bluetooth port. A browser cannot open any of those, so the POS terminal posts here — and
this also dials out to the cloud API, so a phone can print through it without reaching the LAN.

Usage: hankha-print-bridge [options]

Options:
  -v, --version         Print the version and exit
  -h, --help            Print this help and exit
  --enroll <code>       Redeem an enrollment code from Settings > Printing, then exit.
                        Links this bridge to your organization so the POS can send it jobs
                        from any device, including a phone.
  --list-printers       List configured printers and everything this machine can see, then exit
  --supervise           Run the bridge as a child process and start it again whenever it
                        stops unexpectedly (what the Windows scheduled task runs)
  --probe-relay         Exit 0 if this computer can reach the cloud API right now, else 1
  --test-print <id>     Print a test slip on a configured printer, then exit
    [--doc receipt|kitchen] [--station <code>]
                        Which slip: the customer receipt or a kitchen ticket with that
                        station as its banner. Default: by the printer's role in printers.json;
                        untagged, the bills printer gets the receipt and any other a kitchen ticket.

Environment:
  PRINT_BRIDGE_PORT     TCP port to listen on               (default ${DEFAULT_PORT})
  PRINT_BRIDGE_HOST     Address to bind                     (default ${DEFAULT_HOST})
                        Set to 127.0.0.1 to accept only connections from this machine.
  PRINT_BRIDGE_RELAY_URL        Cloud API to poll for jobs  (default https://api.hankha.la)
  PRINT_BRIDGE_RELAY_TRANSPORT  auto | ws | poll            (default auto)
  PRINT_BRIDGE_STATE_DIR        Config, spool and relay.json  (default per-OS)
  PRINT_BRIDGE_TOKEN            Require an 'Authorization: Bearer <token>' header on every
                                route but /health. Set this whenever the bridge binds beyond
                                loopback.
  PRINT_BRIDGE_TLS_CERT         PEM certificate — serve https instead of http (both required)
  PRINT_BRIDGE_TLS_KEY          PEM private key
  PRINT_BRIDGE_LOG_FORMAT       text | json                 (default text)
  PRINT_BRIDGE_LOG_LEVEL        debug | info | warn | error (default info)
  PRINT_BRIDGE_MAX_ATTEMPTS     Retries per job, when nothing printed   (default 3)
  PRINT_BRIDGE_CONNECT_TIMEOUT_MS  Time a network printer gets to accept a connection
                                (default 5000)
  PRINT_BRIDGE_KEEPWARM_MS      Connect to each network printer this often, without printing,
                                so it never falls asleep between tickets. 0 turns it off.
                                (default 60000)
  PRINT_BRIDGE_WATCHDOG_MINUTES  Repair the cloud connection in place once it has been down
                                this long (awake time). The process restarts only when a fresh
                                process can reach the cloud and this one cannot, and only under a
                                supervisor. 0 turns it off. (default 15)
  PRINT_BRIDGE_SERVICE_CONTROL  on | off. 'off' removes the /service routes and the
                                "This computer" card from the page.       (default on)
  PRINT_BRIDGE_MANAGED          What supervises this process, stamped by the installer:
                                launchd-daemon | launchd-agent | scheduled-task | systemd |
                                container. Worked out by probing when unset.

Endpoints:
  GET  /         a status page for a browser: printers, queue, addresses, recent jobs
  GET  /health   liveness, identity, version and this machine's networks
  GET  /status   printers online/offline, queue depth, transports, relay
  POST /probe    { ip, port? }                  can the bridge reach this printer?
  POST /scan     { port? }                      sweep this machine's subnets for printers
  POST /discover { port?, network? }            every printer this machine can see
  POST /print    { ip, port, payload_base64 }   print now, and wait for the answer
  POST /jobs     { printer_id | target, receipt | label | payload_base64 }
  GET  /jobs, GET /jobs/:id, POST /jobs/:id/cancel
  GET  /printers, PUT /printers, POST /printers/:id/test, POST /printers/:id/identify
  GET  /service  what supervises this bridge, where its files are, and what may be done
  GET  /service/cache, POST /service/{restart,autostart,uninstall,reboot,cache}
                 loopback only, origin-pinned, and each needs a confirmation from /service`);
  process.exit(0);
}

/**
 * `--enroll <code>` redeems a one-time code from Settings > Printing and exits.
 *
 * A separate invocation rather than a flag on the long-running service, because enrolling is a
 * one-off act by a person: the installed daemon keeps running untouched, and the operator gets
 * an exit code and a sentence instead of having to read a service log.
 */
const enrollAt = args.indexOf('--enroll');
const testPrintAt = args.indexOf('--test-print');

if (enrollAt !== -1) {
  const given = args[enrollAt + 1];
  if (!given || given.startsWith('-')) {
    console.error('--enroll needs a code, e.g. `hankha-print-bridge --enroll ABCD-2345`');
    process.exit(2);
  }
  // Folded and checked before it is sent, exactly as the pairing page does. Argv used to go
  // upstream verbatim, so a pasted lowercase code was hashed to something the API had never
  // minted and came back as "not valid" — the same sentence a genuinely wrong code gets, and
  // the reason a correct code could look like the wrong one.
  const code = normalizeEnrollCode(given);
  if (!isValidEnrollCode(code)) {
    console.error(ENROLL_CODE_HINT);
    process.exit(2);
  }
  enroll(code)
    .then(({ bridge_id }) => {
      console.log(`Enrolled as bridge ${bridge_id}. Credentials saved to ${statePath()}`);
      console.log('Restart the Print Bridge service to start accepting cloud print jobs.');
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
} else if (args.includes('--supervise')) {
  runSupervisorMain();
} else if (args.includes('--probe-relay')) {
  void probeRelay();
} else if (args.includes('--list-printers')) {
  void listPrinters();
} else if (testPrintAt !== -1) {
  void testPrint(args[testPrintAt + 1], optionValue('--doc'), optionValue('--station'));
} else {
  runService();
}

/**
 * `--probe-relay`: can a brand-new process reach the cloud API?
 *
 * Run by the watchdog when its own relay loop has been down for a while and a fresh loop did not
 * help. This process has its own DNS lookups, TLS trust store and sockets, so its answer separates
 * "the venue's internet is down" (exit 1: do nothing drastic) from "the internet is fine and the
 * running bridge is stuck" (exit 0: only a restart helps). Any HTTP answer at all proves the path —
 * even a 404 means DNS, TCP and TLS all worked. Sends no credential and changes nothing.
 */
async function probeRelay(): Promise<void> {
  warmTlsTrustStore();
  const base = relayUrl(loadState());
  try {
    const res = await relayFetch(`${base}/api/v1/modules/print/installer`, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(Number(process.env.PRINT_BRIDGE_PROBE_TIMEOUT_MS) || 15_000),
    });
    await res.body?.cancel().catch(() => undefined);
    console.log(`reachable: HTTP ${res.status}`);
    process.exit(0);
  } catch (err) {
    console.log(`unreachable: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/** Run `--probe-relay` in a new process. Resolves true only on a clean "reachable". */
function probeRelayFresh(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { command, args: probeArgs } = selfCommand(['--probe-relay']);
      const child = spawn(command, probeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      child.stdout?.on('data', (b: Buffer) => {
        if (out.length < 2000) out += b.toString();
      });
      const timer = setTimeout(() => child.kill(), 30_000);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        log.info(`watchdog: fresh-process probe ${code === 0 ? 'reached' : 'could not reach'} the cloud (${out.trim() || `exit ${code}`})`, {
          event: 'relay.watchdog.probe_result', reachable: code === 0, exit_code: code, detail: out.trim().slice(0, 200) || undefined,
        });
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Both halves of "what printers are there": the ones configured, and the ones present.
 *
 * Shown together because the useful question is almost always the difference between them — a
 * queue that has been renamed, or a printer that is plugged in but not yet in `printers.json`.
 */
async function listPrinters(): Promise<void> {
  const registry = loadRegistry();
  console.log(`Configured printers (${registryPath()}):`);
  if (registry.printers.length === 0) {
    console.log('  (none) — add some with PUT /printers, or write the file directly');
  }
  for (const printer of registry.printers) {
    const where = printer.queue ?? printer.device ?? `${printer.address ?? '?'}:${printer.port ?? ''}`;
    console.log(
      `  ${printer.id.padEnd(16)} ${printer.transport.padEnd(8)} ${printer.type.padEnd(8)} ` +
        `${printer.language.padEnd(7)} ${where}${printer.enabled ? '' : '  (disabled)'}`
    );
  }

  console.log('\nVisible on this machine:');
  const found = await discoverAll();
  for (const transport of found.transports) {
    if (!transport.available) console.log(`  ${transport.kind}: unavailable — ${transport.reason}`);
  }
  if (found.printers.length === 0) console.log('  (nothing found)');
  for (const printer of found.printers) {
    console.log(`  ${printer.transport.padEnd(8)} ${printer.label}${printer.detail ? `  (${printer.detail})` : ''}`);
  }
  process.exit(0);
}

/**
 * Print the same test slip the settings screen prints, straight through the driver.
 *
 * Deliberately NOT through the queue: this is a diagnostic, and the answer wanted is "did this
 * printer take the bytes, right now" rather than "was it accepted for printing later".
 */
async function testPrint(printerId: string | undefined, doc?: string, station?: string): Promise<void> {
  if (!printerId || printerId.startsWith('-')) {
    console.error('--test-print needs a printer id. Run --list-printers to see them.');
    process.exit(2);
  }
  // The same rules as `POST /printers/:id/test`, so a typo here fails the same way it would there.
  const { request, errors } = parseTestPrintBody({ doc, station });
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(2);
  }
  const registry = loadRegistry();
  const printer = findPrinter(registry, printerId);
  if (!printer) {
    console.error(`No printer with id '${printerId}'. Run --list-printers to see them.`);
    process.exit(1);
  }

  try {
    const context = { mainReceiptPrinterId: defaultPrinter(registry, 'receipt')?.id ?? null };
    const chosen = resolveSample(printer, request, context);
    const payload = render(sampleFor(printer, request, context), printer);
    const outcome = await driverFor(printer.transport).send(printer, payload, 15_000);
    if (outcome.ok) {
      const what = chosen.station ? `${chosen.doc} slip, ${chosen.station}` : `${chosen.doc} slip`;
      console.log(`Sent ${payload.length} bytes (${what}) to ${printer.id} in ${outcome.duration_ms}ms.`);
      process.exit(0);
    }
    console.error(`Failed: ${outcome.reason} (${outcome.printed_certainty}) — ${outcome.detail}`);
    process.exit(1);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

/** The word after an option such as `--doc`, or undefined when the option is absent. */
function optionValue(name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith('-')) {
    console.error(`${name} needs a value.`);
    process.exit(2);
  }
  return value;
}

function runService(): void {
  // Every supported flag exits before this point, so anything dash-prefixed still here is a typo.
  const unknown = args.filter((a) => a.startsWith('-'));
  if (unknown.length > 0) {
    console.error(`Unknown option: ${unknown[0]}\nRun with --help to see the supported options.`);
    process.exit(2);
  }

  const PORT = Number(process.env.PRINT_BRIDGE_PORT ?? DEFAULT_PORT);
  const HOST = process.env.PRINT_BRIDGE_HOST?.trim() || DEFAULT_HOST;

  if (!Number.isInteger(PORT) || PORT <= 0 || PORT >= 65536) {
    console.error(`PRINT_BRIDGE_PORT must be a port number, got: ${process.env.PRINT_BRIDGE_PORT}`);
    process.exit(2);
  }

  log.info(`starting ${BRIDGE_SERVICE} v${BRIDGE_VERSION}`, {
    event: 'app.starting', version: BRIDGE_VERSION, pid: process.pid, platform: process.platform,
    arch: process.arch,
    runtime: RUNTIME,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    supervised: supervisedBy() ?? undefined,
    supervisor_pid: process.env.PRINT_BRIDGE_SUPERVISOR_PID?.trim() || undefined,
  });
  // The settings that shape connection and printing behaviour, as this process actually resolved
  // them. Support otherwise has to guess what a venue's bridge.env said. Nothing secret: the
  // token is reported only as whether one is set.
  log.info('config: effective settings', {
    event: 'app.config', host: HOST, port: PORT,
    log_level: process.env.PRINT_BRIDGE_LOG_LEVEL?.trim() || 'info',
    log_format: process.env.PRINT_BRIDGE_LOG_FORMAT?.trim() || 'text',
    relay_transport: process.env.PRINT_BRIDGE_RELAY_TRANSPORT?.trim() || 'auto',
    heartbeat_ms: process.env.PRINT_BRIDGE_HEARTBEAT_MS?.trim() || undefined,
    ack_timeout_ms: process.env.PRINT_BRIDGE_ACK_TIMEOUT_MS?.trim() || undefined,
    watchdog_ms: watchdogLimitMs(),
    send_timeout_ms: process.env.PRINT_BRIDGE_SEND_TIMEOUT_MS?.trim() || undefined,
    connect_timeout_ms: process.env.PRINT_BRIDGE_CONNECT_TIMEOUT_MS?.trim() || undefined,
    sync_timeout_ms: process.env.PRINT_BRIDGE_SYNC_TIMEOUT_MS?.trim() || undefined,
    diag_interval_ms: diagIntervalMs(),
    keepwarm_ms: keepWarmMs(),
    managed: process.env.PRINT_BRIDGE_MANAGED?.trim() || undefined,
    auth_required: Boolean(process.env.PRINT_BRIDGE_TOKEN?.trim()),
    tls: isTlsEnabled(),
  });

  // Before the first connection of any kind: see tls-warmup.ts for the race this closes.
  const warm = warmTlsTrustStore();
  log.debug(warm ? `tls: trust store ready (${warm.roots} roots) in ${warm.ms}ms` : 'tls: trust store warm-up unavailable on this runtime', {
    event: 'tls.warmup', roots: warm?.roots, duration_ms: warm?.ms, runtime: RUNTIME,
  });

  const server = createBridgeServer();

  // Installed as a service, the only trace of a failed start is this line in the log file — so
  // say which address was refused rather than dumping a bare stack trace.
  server.on('error', (err: NodeJS.ErrnoException) => {
    const fields = { event: 'server.listen_failed', host: HOST, port: PORT, err };
    if (err.code === 'EADDRINUSE') {
      // A second copy is the commonest cause, and the right answer is to leave the first one
      // printing. Exit 3 tells a supervisor to stand by instead of restarting into the same wall.
      void bridgeAnswering(PORT, healthHost(HOST)).then((other) => {
        if (other) {
          log.warn(`Port ${PORT} belongs to a Print Bridge that is already running — leaving it be`, {
            event: 'server.already_running', host: HOST, port: PORT,
          });
          process.exit(EXIT_ALREADY_RUNNING);
        }
        log.error(
          `Port ${PORT} is already in use by some other app. Stop it, or set PRINT_BRIDGE_PORT to a free port.`,
          fields
        );
        process.exit(1);
      });
      return;
    } else if (err.code === 'EADDRNOTAVAIL' || err.code === 'EACCES') {
      log.error(`Cannot bind ${HOST}:${PORT} — ${err.code}. Check PRINT_BRIDGE_HOST.`, fields);
    } else {
      log.error(`Print bridge failed to start: ${err.message}`, { ...fields, expected: false });
    }
    process.exit(1);
  });

  // Started once the port is ours, alongside the relay; stopped by `stop()`.
  let diagnostics: ReturnType<typeof startDiagnostics> | null = null;
  let keepWarm: ReturnType<typeof startKeepWarm> | null = null;
  let lan: LanHandle | null = null;

  server.listen(PORT, HOST, () => {
    /*
     * Read the spool back and resume what a previous run left behind — HERE, once the port is ours.
     *
     * This used to run right after `server.listen()` was CALLED, which is before anyone knows it
     * succeeded. A second copy of the bridge (a double-click on a shortcut, an installer racing
     * the scheduled task) loses `EADDRINUSE` a moment later, but by then it had already loaded
     * the spool and started printing from it: it settled the live copy's in-flight job as
     * interrupted, deleted its file, and sent queued jobs to the printer a second time. Only the
     * process that holds the port may touch the spool. `load()` is idempotent, and runs before
     * the first request can arrive because this callback is what starts the accepting.
     */
    queue().load();
    // Only the process that holds the port may claim the run record, for the same reason it alone
    // may read the spool: a second copy losing EADDRINUSE must not overwrite the live one's.
    beginRun(join(stateDir(), 'run.json'));

    const scheme = isTlsEnabled() ? 'https' : 'http';
    log.info(`${BRIDGE_SERVICE} v${BRIDGE_VERSION} listening on ${scheme}://${HOST}:${PORT}`, {
      event: 'server.listening', host: HOST, port: PORT, scheme, version: BRIDGE_VERSION,
    });
    if (process.env.PRINT_BRIDGE_TOKEN?.trim()) {
      log.info('  a bearer token is required on every route except /health', { event: 'server.auth_required' });
    } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
      // Not fatal, but worth saying out loud: on a shop box this means every device on the
      // venue Wi-Fi, guest phones included, can drive the printers.
      log.warn('  WARNING: bound beyond loopback with no PRINT_BRIDGE_TOKEN set', { event: 'server.open_lan' });
    }
    // The one line in this banner an operator can act on: everything else here is for whoever
    // reads the log file afterwards, and this is where they find out there is a page at all.
    log.info(`  open ${scheme}://localhost:${PORT} in a browser to see printers, queue and jobs`, {
      event: 'server.page', url: `${scheme}://localhost:${PORT}`,
    });

    if (HOST === '127.0.0.1' || HOST === 'localhost') {
      // Not a warning — this is the intended setup on a till, and saying so out loud stops
      // someone "fixing" it when another terminal can't connect.
      log.info('  bound to loopback: only this computer can reach the bridge', { event: 'server.loopback' });
    } else {
      // The operator needs this to point other terminals at the right address, and it's the
      // fastest way to spot "the printers are on a different network than this PC".
      for (const iface of localInterfaces()) {
        log.info(`  reachable on this LAN at ${scheme}://${iface.address}:${PORT}  (${iface.cidr})`, {
          event: 'server.interface', address: iface.address, cidr: iface.cidr,
        });
      }
    }

    const registry = loadRegistry();
    log.info(
      `  ${registry.printers.length} printer(s) configured in ${registryPath()}`,
      { event: 'registry.loaded', printers: registry.printers.length, path: registryPath() }
    );

    // Started only once the port is ours: a second copy that loses `EADDRINUSE` must not have
    // already sent a heartbeat or claimed work on its way out.
    // The outbound half: dial the cloud API and wait for jobs, so a phone or a till on mobile data
    // can print through this bridge without reaching the LAN itself. A no-op (with one log line)
    // until this bridge holds a credential, so an existing LAN-only install is unaffected.
    startRelay();

    // The other outbound half, and the only one a brand-new install exercises: announce this
    // machine to the API and put a code on screen for a tablet to scan. Returns immediately when
    // a credential already exists, so the two are safe to call unconditionally and in this order
    // — `startRelay` gets first refusal on an already-paired bridge.
    startPairing();

    diagnostics = startDiagnostics();
    keepWarm = startKeepWarm();
    registerHealthSources({ reach: (id) => keepWarm?.reach(id) ?? { reachable: null, last_ok_at: null, checked_at: null } });
    // The failover's known-down skip and failback read the same sightings (contract §2).
    queue().setReachSource((id) => keepWarm?.reach(id) ?? { reachable: null, last_ok_at: null, checked_at: null });
    // The cloud gets the state, not the error text: `last_error` is whatever a failed fetch said
    // and can carry an address. It stays on the till's own /health, where an operator reads it.
    setHeartbeatHealth(() => {
      const { last_error: _localOnly, ...health } = bridgeHealth();
      return health;
    });
    // Woken from sleep: ask the cloud and the printers again now, not when their timers lapse.
    onResume(() => {
      wakeRelay();
      // Sockets that slept through a minute or more are almost always dead even when they still
      // read as connected; a fresh loop costs a second, waiting for the ack timeout costs 95.
      if (isRelayRunning()) void restartRelay('resumed from sleep');
      void keepWarm?.pass();
    });

    /*
     * The LAN print API (M5): a second listener, started only when `<stateDir>/lan.json` enables
     * it. With no such file nothing here runs — no port, no key, no file written — and this is the
     * M1 Bridge. It starts here, once the main port and the spool are ours, for the same reason the
     * relay does: a second copy that loses EADDRINUSE must not already be accepting print jobs.
     * A failure to start it is logged and survived; the Bridge's job is to print.
     */
    try {
      /*
       * An unpaired Bridge has no relay.json, and `loadState()` invents a NEW install id on every
       * call that finds none. The cache below re-reads every 2 s, so `hello` told a terminal a
       * different identity every couple of seconds, and a different one again from `pair-info`
       * (which saves its own). Save the first one now so every answer, and every restart, agrees.
       * Only when the LAN API is on: nothing else reads the id before enrolment, which overwrites it.
       */
      if (!existsSync(statePath())) saveState(loadState());
      let idCache: { at: number; id: string | null; install: string } | null = null;
      const identity = () => {
        // relay.json is a file read; a request must not pay for one each time.
        if (!idCache || Date.now() - idCache.at > 2_000) {
          const st = loadState();
          idCache = { at: Date.now(), id: st.bridge_id ?? null, install: st.install_id };
        }
        return idCache;
      };
      lan = startLan({
        mainPort: PORT,
        queue: () => queue(),
        installId: () => identity().install,
        bridgeId: () => identity().id,
        relayConnected: () => relayStatus().connected,
        reach: (id) => keepWarm?.reach(id) ?? { reachable: null, last_ok_at: null, checked_at: null },
        // Only used when lan.json also says pairing_over_lan: true (M9). Same endings as the cloud
        // pairing loop: stop asking the cloud for a code, and bring the relay up on the new token.
        pairingDeps: {
          relayBase: (state) => relayUrl(state),
          describe: () => ({ hostname: osHostname(), platform: osPlatform(), arch: osArch(), version: BRIDGE_VERSION }),
          onPaired: () => {
            // `hello` must say the new bridge id at once, not after the 2 s the cache would keep the
            // pre-pairing answer (a terminal that pairs and immediately asks sees null otherwise).
            idCache = null;
            stopPairing();
            if (!isRelayRunning()) startRelay();
            else wakeRelay();
          },
        },
      });
    } catch (err) {
      log.error('lan: could not start the LAN print API — the Bridge carries on without it', {
        event: 'lan.start_failed', err, expected: false,
      });
    }
    log.info(`ready in ${Math.round(process.uptime() * 1000)}ms`, {
      event: 'app.ready', startup_ms: Math.round(process.uptime() * 1000),
    });
  });

  // The spool is read back inside the `listen` callback above, not here: see the comment there.

  /*
   * Survive an unexpected throw instead of vanishing.
   *
   * Node's default for an unhandled rejection is to end the process, and this one is a printer
   * daemon with no window: it comes back only when launchd or Task Scheduler notices, and the
   * operator's evidence is a till that has stopped printing. `runRoute` in server.ts already
   * answers the request that caused it — these are the backstop for everything off the request
   * path (a relay dispatch, a queue lane, a transport callback), where the right move is to log
   * loudly and keep taking print jobs rather than take the venue down over one bad frame.
   */
  process.on('unhandledRejection', (reason) => {
    log.error(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`, {
      event: 'process.unhandled_rejection', err: reason, expected: false,
    });
  });
  process.on('uncaughtException', (err) => {
    log.error(`uncaught exception: ${err.message}`, { event: 'process.uncaught_exception', err, expected: false });
  });
  // The last line any process writes. Paired with `server.shutdown`, it tells a clean stop from a
  // crash (no shutdown line) and a watchdog restart (exit 1) apart from a service stop (exit 0).
  // Why this process is stopping, once something has decided it is. Read by the exit handler below.
  let stopReason: string | null = null;
  process.on('exit', (code) => {
    log.info(`exiting with code ${code} after ${Math.round(process.uptime())}s`, {
      event: 'process.exit', code, uptime_s: Math.round(process.uptime()),
    });
    // Not reached by a kill, which is exactly how the next run tells the two apart.
    endRun(stopReason ?? `exit ${code}`, code);
  });

  /*
   * One graceful stop, three callers: SIGINT, SIGTERM, and `POST /service/restart`.
   *
   * launchd and Task Scheduler both stop the process with a signal, and exiting cleanly keeps a
   * restart from being logged as a crash. The restart route needs exactly this sequence too, so
   * it is registered rather than reimplemented — see lifecycle.ts.
   *
   * `exitCode` is not decoration on Windows: a scheduled task that ends CLEANLY is not restarted
   * by `-RestartInterval`, which only fires when the task ends in error. Exiting 1 is what the
   * restart route falls back to when it could not write its respawn helper.
   */
  let shuttingDown = false;
  const stop = (exitCode: number, why: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopReason = why;
    endRun(why, exitCode);
    // The relay is not closed here — the process exit ends it — so the server sees this as an
    // abnormal close. Recording the session that was open is what lets the two logs be matched.
    const relay = relayDiagnostics();
    log.info(`${BRIDGE_SERVICE} shutting down`, {
      event: 'server.shutdown', signal: why, exitCode, uptime_s: Math.round(process.uptime()),
      relay_connected: relay.connected, connection_id: relay.connection_id ?? undefined,
      queue_pending: queue().pending(),
    });
    diagnostics?.stop();
    keepWarm?.stop();
    void lan?.stop();
    // A result report waiting to retry gives up now, with a line saying so, instead of holding a
    // timer the exit then kills silently.
    markRelayShutdown();

    server.close();
    // Let the write already on the wire finish. Jobs still WAITING are left on disk on purpose:
    // they resume next start, and printing a backlog during a restart is how a service bounce
    // turns into a paper jam.
    const drainStartedAt = Date.now();
    void queue()
      .drain(DRAIN_TIMEOUT_MS)
      .then(() => {
        log.info(`queue drained in ${Date.now() - drainStartedAt}ms`, {
          event: 'server.drain', duration_ms: Date.now() - drainStartedAt, pending_left: queue().pending(),
        });
        process.exit(exitCode);
      })
      .catch((err: unknown) => {
        log.error('draining the queue failed during shutdown', { event: 'server.drain_failed', err, expected: false });
        process.exit(exitCode);
      });

    // Backstop, in case a socket or an in-flight scan refuses to settle.
    setTimeout(() => {
      log.warn(`shutdown did not finish within ${(DRAIN_TIMEOUT_MS + 4000) / 1000}s — forcing exit`, {
        event: 'server.shutdown_timeout', timeout_ms: DRAIN_TIMEOUT_MS + 4000, pending_left: queue().pending(),
      });
      process.exit(exitCode);
    }, DRAIN_TIMEOUT_MS + 4000).unref();
  };

  registerStopper((exitCode) => stop(exitCode, 'service-request'));

  /*
   * Who would start this process again if it exited. Only then may the watchdog ask for a
   * restart; on a Windows till still running the 1.15.0 launcher (no `--supervise`), Task Scheduler
   * is known not to, so the watchdog repairs in place and never exits.
   */
  const supervisor = supervisedBy();
  const canRestart = supervisor === 'self' || (supervisor !== null && /^(launchd|systemd|container)/.test(supervisor));
  const watchdog: Watchdog = createWatchdog({
    limitMs: watchdogLimitMs(),
    softResetGraceMs: softResetGraceMs(),
    // Drills only: a shorter tick so a recovery can be watched in seconds. Never set on a till.
    intervalMs: Number(process.env.PRINT_BRIDGE_WATCHDOG_TICK_MS) >= 100 ? Number(process.env.PRINT_BRIDGE_WATCHDOG_TICK_MS) : undefined,
    // Not mid-service: a restart takes local printing down for a few seconds. Five minutes of
    // quiet is "between rushes".
    inUse: () => queue().isInUse(5 * 60_000),
    // So a repair that did not help is not repeated at once, even across a restart.
    backoff: fileBackoffStore(join(stateDir(), 'watchdog.json')),
    probe: () => {
      const st = relayStatus();
      return {
        enrolled: st.enrolled, connected: st.connected, rejected: isRelayRejected(), running: isRelayRunning(),
        stale: isRelayStale(),
      };
    },
    softReset: (reason) => void restartRelay(`watchdog: ${reason}`),
    probeFresh: probeRelayFresh,
    // 75 = "restart me": the built-in supervisor starts it again at once; launchd/systemd do too.
    restart: canRestart ? (reason) => stop(EXIT_RESTART, `watchdog: ${reason}`) : undefined,
  });
  registerHealthSources({ watchdog: () => watchdog.state() });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => stop(0, signal));
  }
}
