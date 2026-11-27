import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import { dirname } from 'node:path';
import { jsonFormat, log, LogGate, renderJson, renderText, setLogSink } from './log.js';
import { selfCommand } from './self-exec.js';
import { BRIDGE_SERVICE } from './version.js';

/**
 * `hankha-print-bridge --supervise`: the one process manager on a Windows till.
 *
 * Task Scheduler cannot be trusted to bring the bridge back. On the venue till in the 2026-11-27
 * incident, `-RestartInterval 1 minute` never fired for any of 13 exits, and the 5-minute repeat
 * only runs once a real boot has armed it — so after a reinstall, on a till that sleeps instead
 * of rebooting, an exit was permanent. The scheduled task now starts THIS, and this starts the
 * bridge as a child and starts it again whenever it ends for any reason but a deliberate stop.
 *
 * It holds no port, prints nothing and loads no configuration of its own, so there is next to
 * nothing in it that can fail. The child's output is inherited, so bridge.log stays one file
 * with the supervisor's few lines among the bridge's.
 *
 * Exit codes the child uses to talk to it:
 *   0  deliberate stop (uninstall, autostart off, Stop) → the supervisor ends too
 *   75 restart me (watchdog `stuck`, the page's Restart) → started again at once
 *   3  another bridge already answers on this port → wait for it to go away, then take over
 *   2  configuration error → retried at the longest backoff, in case it gets fixed
 *   anything else, or killed → started again after a backoff (1 s doubling to 60 s)
 *
 * It also watches the child from outside: a bridge whose `/health` has not answered for 90 s is
 * hung (an event loop that never comes back cannot notice that itself) and is replaced.
 */
export const EXIT_OK = 0;
export const EXIT_CONFIG = 2;
export const EXIT_ALREADY_RUNNING = 3;
export const EXIT_RESTART = 75;

export interface ChildHandle {
  pid: number | undefined;
  exited: Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}

export interface SupervisorDeps {
  startChild: () => ChildHandle;
  /** Is a bridge answering /health on this computer right now? */
  bridgeAnswering: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** A run at least this long resets the backoff. */
  healthyRunMs?: number;
  crashLoopWindowMs?: number;
  crashLoopCount?: number;
  /** How often to look for the other bridge to go away after an `EXIT_ALREADY_RUNNING`. */
  otherPollMs?: number;
  /** Health polling of the child. 0 turns it off. */
  healthPollMs?: number;
  /** Consecutive failed polls, after the start grace, before the child is replaced. */
  healthMisses?: number;
  startGraceMs?: number;
}

export interface Supervisor {
  /** Resolves with the code the supervisor process should exit with. */
  run(): Promise<number>;
  /** A deliberate stop of the whole thing (SIGINT/SIGTERM): stop the child and end. */
  stop(): void;
}

export function createSupervisor(deps: SupervisorDeps): Supervisor {
  const minBackoff = deps.minBackoffMs ?? 1_000;
  const maxBackoff = deps.maxBackoffMs ?? 60_000;
  const healthyRunMs = deps.healthyRunMs ?? 5 * 60_000;
  const loopWindow = deps.crashLoopWindowMs ?? 10 * 60_000;
  const loopCount = deps.crashLoopCount ?? 5;
  const otherPollMs = deps.otherPollMs ?? 30_000;
  const healthPollMs = deps.healthPollMs ?? 30_000;
  const healthMisses = deps.healthMisses ?? 3;
  const startGraceMs = deps.startGraceMs ?? 60_000;
  const gate = new LogGate(10 * 60_000, deps.now);

  let stopping = false;
  let current: ChildHandle | null = null;
  let wakeStop: (() => void) | null = null;

  const stop = () => {
    if (stopping) return;
    stopping = true;
    log.info('supervisor: stopping the bridge', { event: 'supervisor.stopping', pid: current?.pid });
    current?.kill();
    wakeStop?.();
  };

  /** A sleep that a stop cuts short. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        wakeStop = null;
        resolve();
      };
      wakeStop = done;
      void deps.sleep(ms).then(done);
    });

  /** Poll the child's /health; replace it once it has stopped answering for good. */
  const watchHealth = (child: ChildHandle, startedAt: number, alive: () => boolean) => {
    if (healthPollMs <= 0) return;
    void (async () => {
      let misses = 0;
      while (alive() && !stopping) {
        await deps.sleep(healthPollMs);
        if (!alive() || stopping) return;
        if (deps.now() - startedAt < startGraceMs) continue;
        if (await deps.bridgeAnswering()) {
          misses = 0;
          continue;
        }
        misses += 1;
        if (misses >= healthMisses && alive()) {
          log.error(`supervisor: the bridge has not answered on its port for ${misses} checks — replacing it`, {
            event: 'supervisor.child_unresponsive', pid: child.pid, misses, poll_ms: healthPollMs, expected: false,
          });
          child.kill();
          return;
        }
      }
    })();
  };

  const run = async (): Promise<number> => {
    let consecutive = 0;
    let restarts = 0;
    const recent: number[] = [];
    log.info('supervisor: starting', { event: 'supervisor.starting', pid: process.pid });

    while (!stopping) {
      const startedAt = deps.now();
      let child: ChildHandle;
      try {
        child = deps.startChild();
      } catch (err) {
        log.error('supervisor: could not start the bridge', { event: 'supervisor.spawn_failed', err, expected: false });
        await pause(maxBackoff);
        continue;
      }
      current = child;
      let alive = true;
      log.info(`supervisor: bridge started (pid ${child.pid ?? '?'})`, {
        event: 'supervisor.child_started', pid: child.pid, restarts,
      });
      watchHealth(child, startedAt, () => alive);
      const { code, signal } = await child.exited;
      alive = false;
      current = null;
      const uptimeS = Math.round((deps.now() - startedAt) / 1000);
      if (stopping) break;

      if (code === EXIT_OK) {
        log.info('supervisor: the bridge stopped on purpose — stopping too', {
          event: 'supervisor.child_exit', code, signal, uptime_s: uptimeS, action: 'stop',
        });
        return EXIT_OK;
      }

      if (deps.now() - startedAt >= healthyRunMs) consecutive = 0;
      restarts += 1;
      let waitMs: number;
      let action: string;
      if (code === EXIT_RESTART) {
        waitMs = 250;
        action = 'restart-requested';
        consecutive = 0;
      } else if (code === EXIT_ALREADY_RUNNING) {
        action = 'wait-for-other';
        waitMs = 0;
      } else if (code === EXIT_CONFIG) {
        action = 'config-error';
        waitMs = maxBackoff;
      } else {
        action = signal ? 'killed' : 'crashed';
        waitMs = Math.min(maxBackoff, minBackoff * 2 ** consecutive);
        consecutive += 1;
      }
      (action === 'restart-requested' || action === 'wait-for-other' ? log.info : log.warn)(
        `supervisor: bridge exited (code ${code ?? 'none'}${signal ? `, signal ${signal}` : ''}) after ${uptimeS}s — ${action}`,
        { event: 'supervisor.child_exit', code, signal, uptime_s: uptimeS, action, restart_in_ms: waitMs, restarts },
      );

      recent.push(deps.now());
      while (recent.length > 0 && deps.now() - (recent[0] ?? 0) > loopWindow) recent.shift();
      if (recent.length >= loopCount && action !== 'wait-for-other') {
        const pass = gate.hit('supervisor.crash_loop');
        if (pass) {
          log.warn(`supervisor: the bridge has restarted ${recent.length} times in ${Math.round(loopWindow / 60_000)} min`, {
            event: 'supervisor.crash_loop', restarts_in_window: recent.length, repeated: pass.repeated || undefined,
          });
        }
      }

      if (action === 'wait-for-other') {
        // Another copy owns the port and is printing. Leave it alone; take over when it goes.
        log.info('supervisor: another Print Bridge is already running on this computer — standing by', {
          event: 'supervisor.standby', poll_ms: otherPollMs,
        });
        while (!stopping) {
          await pause(otherPollMs);
          if (stopping || !(await deps.bridgeAnswering())) break;
        }
        if (!stopping) log.info('supervisor: the other Print Bridge has gone — taking over', { event: 'supervisor.takeover' });
        continue;
      }
      await pause(waitMs);
    }
    return EXIT_OK;
  };

  return { run, stop };
}

/** GET /health on this computer; true only when it is a Print Bridge answering. */
export function bridgeAnswering(port: number, host = '127.0.0.1', timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ host, port, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (body.length < 65_536) body += chunk;
      });
      res.on('end', () => {
        try {
          resolve((JSON.parse(body) as { service?: unknown }).service === BRIDGE_SERVICE);
        } catch {
          resolve(false);
        }
      });
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** The address to check the local bridge on: loopback unless it is bound to one interface only. */
export function healthHost(bindHost: string | undefined): string {
  const h = bindHost?.trim();
  return !h || h === '0.0.0.0' || h === '::' || h === 'localhost' ? '127.0.0.1' : h;
}

/**
 * bridge.log, owned by the supervisor so it can be rotated while the bridge runs.
 *
 * The launcher used to redirect the bridge's output into the file and rotate it only when the
 * task started. With the supervisor the task starts once and runs for weeks, so that rotation
 * would never happen again; and a file another process holds open cannot be renamed on Windows.
 * Keeps one previous file (`bridge.log.1`), as the launcher did.
 */
export interface LogFile {
  write(text: string): void;
  close(): void;
}

export function openLogFile(path: string, maxBytes = 5 * 1024 * 1024): LogFile {
  mkdirSync(dirname(path), { recursive: true });
  let fd = openSync(path, 'a');
  let size = fstatSync(fd).size;
  const rotate = () => {
    try {
      closeSync(fd);
      renameSync(path, `${path}.1`);
    } catch {
      /* keep writing to whatever is there; a full disk is not a reason to stop printing */
    }
    fd = openSync(path, 'a');
    size = fstatSync(fd).size;
  };
  return {
    write(text) {
      try {
        const buf = Buffer.from(text);
        writeSync(fd, buf);
        size += buf.length;
        if (size > maxBytes) rotate();
      } catch {
        /* the log must never be what takes the bridge down */
      }
    },
    close() {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    },
  };
}

/** Start the real bridge as a child of this process; its output goes to `logFile` when given. */
export function spawnBridgeChild(logFile?: LogFile): ChildHandle {
  const { command, args } = selfCommand([]);
  const child = spawn(command, args, {
    stdio: logFile ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
    env: { ...process.env, PRINT_BRIDGE_SUPERVISED: 'self', PRINT_BRIDGE_SUPERVISOR_PID: String(process.pid) },
  });
  if (logFile) {
    child.stdout?.on('data', (b: Buffer) => logFile.write(b.toString()));
    child.stderr?.on('data', (b: Buffer) => logFile.write(b.toString()));
  }
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    // 'close', not 'exit': it waits for the output pipes to drain, so the child's last lines land
    // in the log before the supervisor writes its own line about the exit.
    child.once('close', (code, signal) => resolve({ code, signal }));
    // A spawn that fails outright (the binary vanished mid-upgrade) emits 'error' and no 'exit'.
    child.once('error', (err) => {
      log.error(`supervisor: the bridge process failed (${err.message})`, { event: 'supervisor.child_error', err });
      resolve({ code: null, signal: 'spawn-error' });
    });
  });
  return { pid: child.pid, exited, kill: () => void child.kill() };
}

/** `--supervise [--log <file>]`: run until stopped, then exit with what the supervisor says. */
export function runSupervisorMain(argv: string[] = process.argv.slice(2)): void {
  const logAt = argv.indexOf('--log');
  const logPath = logAt !== -1 ? argv[logAt + 1] : undefined;
  let logFile: LogFile | undefined;
  if (logPath && !logPath.startsWith('-')) {
    try {
      logFile = openLogFile(logPath);
      const file = logFile;
      setLogSink((record) => file.write(`${jsonFormat() ? renderJson(record) : renderText(record, new Date())}\n`));
    } catch (err) {
      log.error(`supervisor: cannot open ${logPath} — logging to the console instead`, { event: 'supervisor.log_failed', err });
    }
  }
  const port = Number(process.env.PRINT_BRIDGE_PORT ?? 9200);
  const host = healthHost(process.env.PRINT_BRIDGE_HOST);
  // Over https the check would need the venue's certificate; skip the hang check rather than guess.
  const tls = Boolean(process.env.PRINT_BRIDGE_TLS_CERT?.trim());
  const sup = createSupervisor({
    startChild: () => spawnBridgeChild(logFile),
    bridgeAnswering: () => (Number.isInteger(port) && port > 0 ? bridgeAnswering(port, host) : Promise.resolve(false)),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    healthPollMs: tls ? 0 : undefined,
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => sup.stop());
  process.on('uncaughtException', (err) => {
    log.error(`supervisor: uncaught exception: ${err.message}`, { event: 'supervisor.uncaught_exception', err, expected: false });
  });
  process.on('unhandledRejection', (reason) => {
    log.error(`supervisor: unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`, {
      event: 'supervisor.unhandled_rejection', err: reason, expected: false,
    });
  });
  void sup.run().then((code) => {
    logFile?.close();
    process.exit(code);
  });
}
