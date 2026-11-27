#!/usr/bin/env node
/*
 * Stay-up drill: the failure scenarios behind the 2026-11-27 incident, run against a REAL bridge
 * process under its own supervisor. No dependencies; Node >= 22.
 *
 *   node scripts/drill-stay-up.mjs --bridge-bin <compiled binary>      (or omit: node + tsx src/index.ts)
 *   node scripts/drill-stay-up.mjs --only kill9,stuck                   (a subset)
 *
 * WHAT IT IS. `hankha-print-bridge --supervise --log <file>` on a free port, with a scratch state
 * directory, a FAKE cloud API (heartbeat, long-poll, websocket with acks, job results, the
 * installer URL the probe asks for) and two FAKE ESC/POS printers on this machine's private LAN
 * address. Each scenario breaks something, then checks the bridge's log, /health and what the
 * fake printers actually received. Every job carries `JOB:<id>;` so paper is counted per job.
 *
 * WHAT IT IS NOT. It never touches a real printer, the installed bridge on :9200, or the real state
 * directory. "Wi-Fi down" here is closed ports, not a dead radio; "sleep" is SIGSTOP, not a laptop
 * lid. It does not exercise Task Scheduler or print-bridge.cmd (Windows only).
 *
 * Timers are shortened through drill-only settings (watchdog tick 1 s, limit 6 s, grace 3 s,
 * heartbeat 1 s, resume gap 3 s) so a recovery that takes 15+ minutes on a till takes seconds here.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
const BIN = opt('--bridge-bin');
const ONLY = opt('--only')?.split(',');
const KEEP = argv.includes('--keep');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function record(name, pass, evidence) {
  results.push({ name, pass, evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  — ${evidence}`);
}
async function waitFor(cond, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await sleep(100);
  }
}

function lanIp() {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address;
    }
  }
  throw new Error('this machine has no private IPv4 address; the bridge only prints to RFC1918 addresses');
}
async function freePort() {
  const s = createTcpServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// ------------------------------------------------------------------ fake printer

class FakePrinter {
  constructor(name, host) {
    this.name = name;
    this.host = host;
    this.mode = 'up'; // up | reset | stall
    this.stallMs = 0;
    this.counts = new Map();
    this.order = [];
    this.sockets = new Set();
    this.server = null;
    this.port = 0;
  }
  async start(port = this.port) {
    this.server = createTcpServer((sock) => {
      this.sockets.add(sock);
      sock.on('close', () => this.sockets.delete(sock));
      sock.on('error', () => undefined);
      const chunks = [];
      let total = 0;
      let counted = false;
      const count = () => {
        if (counted) return;
        counted = true;
        const text = Buffer.concat(chunks).toString('latin1');
        for (const m of text.matchAll(/JOB:([A-Za-z0-9._-]+);/g)) {
          this.counts.set(m[1], (this.counts.get(m[1]) ?? 0) + 1);
          this.order.push(m[1]);
        }
      };
      if (this.mode === 'stall') {
        sock.pause();
        setTimeout(() => sock.resume(), this.stallMs).unref();
      }
      if (this.mode === 'reset') {
        // Powered off mid-slip: stop reading, so the slip cannot all fit in the socket buffers,
        // then drop the connection while the bridge is still writing.
        sock.pause();
        setTimeout(() => sock.resetAndDestroy(), 300).unref();
      }
      sock.on('data', (d) => {
        chunks.push(d);
        total += d.length;
      });
      sock.on('end', () => {
        count();
        sock.end();
      });
      sock.on('close', count);
    });
    await new Promise((r, j) => {
      this.server.once('error', j);
      this.server.listen(port, this.host, r);
    });
    this.port = this.server.address().port;
  }
  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise((r) => this.server?.close(() => r()) ?? r());
    this.server = null;
  }
  printed(id) {
    return this.counts.get(id) ?? 0;
  }
}

// ------------------------------------------------------------------ fake cloud API

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  return Buffer.concat([head, payload]);
}

class FakeRelay {
  constructor() {
    this.mode = 'up'; // up | hang | 503
    this.heartbeats = 0;
    this.lastHealth = null;
    this.results = [];
    this.pending = [];
    this.ws = new Set();
    this.server = null;
    this.port = 0;
  }
  async start(port = this.port) {
    this.server = createHttpServer((req, res) => this.http(req, res));
    this.server.on('upgrade', (req, socket) => this.upgrade(req, socket));
    await new Promise((r) => this.server.listen(port, '127.0.0.1', r));
    this.port = this.server.address().port;
  }
  async stop() {
    for (const s of this.ws) s.destroy();
    this.server?.closeAllConnections?.();
    await new Promise((r) => this.server?.close(() => r()) ?? r());
    this.server = null;
  }
  http(req, res) {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (this.mode === 'hang') return;
      const url = req.url ?? '';
      if (url.startsWith('/api/v1/modules/print/installer')) {
        res.writeHead(302, { location: 'https://example.invalid/' }).end();
        return;
      }
      if (this.mode === '503') {
        res.writeHead(503).end();
        return;
      }
      if (url.includes('/bridge/heartbeat')) {
        this.heartbeats += 1;
        try {
          this.lastHealth = JSON.parse(body).health ?? null;
        } catch {
          /* ignore */
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{}}');
        return;
      }
      const result = url.match(/\/bridge\/jobs\/([^/]+)\/result/);
      if (result) {
        this.results.push({ job_id: decodeURIComponent(result[1]), body: JSON.parse(body || '{}') });
        res.writeHead(200).end('{}');
        return;
      }
      if (url.includes('/bridge/work')) {
        const next = this.pending.shift();
        if (next) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(next));
          return;
        }
        setTimeout(() => res.writeHead(204).end(), 300);
        return;
      }
      res.writeHead(404).end();
    });
  }
  upgrade(req, socket) {
    socket.on('error', () => undefined);
    if (this.mode === 'hang') return;
    if (this.mode !== 'up') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.ws.add(socket);
    socket.on('close', () => this.ws.delete(socket));
    let buf = Buffer.alloc(0);
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        buf = buf.subarray(need);
        if (op === 8) {
          socket.end(frame(8, payload.subarray(0, 2)));
          return;
        }
        if (op === 9) socket.write(frame(10, payload));
        if (op === 1) {
          let msg = {};
          try {
            msg = JSON.parse(payload.toString('utf8'));
          } catch {
            /* ignore */
          }
          if (msg.type === 'hello' || msg.type === 'heartbeat') {
            this.heartbeats += 1;
            socket.write(frame(1, Buffer.from(JSON.stringify({ type: 'ack', for: msg.type, ready: true }))));
            for (const job of this.pending.splice(0)) socket.write(frame(1, Buffer.from(JSON.stringify(job))));
          }
        }
      }
    });
  }
}

// ------------------------------------------------------------------ the bridge under test

class Bridge {
  constructor(env, logFile) {
    this.env = env;
    this.logFile = logFile;
    this.sup = null;
    this.supExit = null;
  }
  command(args) {
    return BIN ? { cmd: BIN, args } : { cmd: process.execPath, args: ['--import', 'tsx', join(ROOT, 'src/index.ts'), ...args] };
  }
  startSupervisor() {
    const { cmd, args } = this.command(['--supervise', '--log', this.logFile]);
    this.sup = spawn(cmd, args, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'], cwd: tmpdir() });
    this.supOut = '';
    this.sup.stdout.on('data', (d) => (this.supOut += d));
    this.sup.stderr.on('data', (d) => (this.supOut += d));
    this.supExit = new Promise((r) => this.sup.once('exit', (code, signal) => r({ code, signal })));
  }
  log() {
    return existsSync(this.logFile) ? readFileSync(this.logFile, 'utf8') : '';
  }
  events(name) {
    return this.log().split('\n').filter((l) => l.includes(`event=${name} `) || l.endsWith(`event=${name}}`));
  }
  async health() {
    try {
      const res = await fetch(`http://127.0.0.1:${this.env.PRINT_BRIDGE_PORT}/health`, { signal: AbortSignal.timeout(2000) });
      return await res.json();
    } catch {
      return null;
    }
  }
  async post(path, body, timeoutMs = 15000) {
    const res = await fetch(`http://127.0.0.1:${this.env.PRINT_BRIDGE_PORT}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  async job(id) {
    const res = await fetch(`http://127.0.0.1:${this.env.PRINT_BRIDGE_PORT}/jobs/${id}`, { signal: AbortSignal.timeout(2000) });
    return res.status === 200 ? (await res.json()).job ?? null : null;
  }
}

const payload = (id, extra = 0) => Buffer.concat([Buffer.from(`\x1b@JOB:${id};drill\n`), Buffer.alloc(extra, 0x20)]).toString('base64');

// ------------------------------------------------------------------ scenarios

async function main() {
  const host = lanIp();
  const scratch = mkdtempSync(join(tmpdir(), 'hankha-drill-'));
  const stateDir = join(scratch, 'state');
  mkdirSync(stateDir, { recursive: true });
  const logFile = join(scratch, 'logs', 'bridge.log');

  const a = new FakePrinter('a', host);
  const b = new FakePrinter('b', host);
  await a.start();
  await b.start();
  const relay = new FakeRelay();
  await relay.start();
  const port = await freePort();

  writeFileSync(
    join(stateDir, 'printers.json'),
    JSON.stringify({
      printers: [
        { id: 'a', transport: 'network', type: 'receipt', language: 'escpos', address: host, port: a.port, enabled: true },
        { id: 'b', transport: 'network', type: 'receipt', language: 'escpos', address: host, port: b.port, enabled: true },
      ],
    })
  );
  writeFileSync(
    join(stateDir, 'relay.json'),
    JSON.stringify({ install_id: 'drill-install-0001', bridge_id: '24', token: 'drill-token-secret', relay_url: `http://127.0.0.1:${relay.port}` })
  );

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    PRINT_BRIDGE_PORT: String(port),
    PRINT_BRIDGE_HOST: '127.0.0.1',
    PRINT_BRIDGE_STATE_DIR: stateDir,
    PRINT_BRIDGE_RELAY_URL: `http://127.0.0.1:${relay.port}`,
    PRINT_BRIDGE_RELAY_TRANSPORT: 'auto',
    PRINT_BRIDGE_HEARTBEAT_MS: '1000',
    PRINT_BRIDGE_WATCHDOG_MINUTES: '0.1',
    PRINT_BRIDGE_WATCHDOG_GRACE_S: '3',
    PRINT_BRIDGE_WATCHDOG_TICK_MS: '1000',
    PRINT_BRIDGE_PROBE_TIMEOUT_MS: '3000',
    PRINT_BRIDGE_RESUME_GAP_MS: '3000',
    PRINT_BRIDGE_KEEPWARM_MS: '5000',
    PRINT_BRIDGE_SERVICE_CONTROL: 'off',
    PRINT_BRIDGE_LOG_LEVEL: 'info',
  };
  const bridge = new Bridge(env, logFile);
  console.log(`drill: bridge ${BIN ?? 'src/index.ts'} on :${port}, relay :${relay.port}, printers ${host}:${a.port}/${b.port}, scratch ${scratch}`);
  bridge.startSupervisor();

  const want = (name) => !ONLY || ONLY.includes(name);
  const connected = async () => (await bridge.health())?.relay?.connected === true;
  const pid = async () => (await bridge.health())?.pid ?? null;
  const childStarts = () => bridge.events('supervisor.child_started').length;

  try {
    // -------------------------------------------------- start
    const h0 = await waitFor(async () => ((await bridge.health())?.relay?.connected ? bridge.health() : null), 20000, 'bridge up and connected');
    record(
      'start: runs under its own supervisor and connects',
      h0.health?.supervised === 'self' && h0.pid !== bridge.sup.pid && h0.state === 'healthy',
      `child pid ${h0.pid}, supervisor pid ${bridge.sup.pid}, supervised=${h0.health?.supervised}, state=${h0.state}, version ${h0.version}`
    );

    // -------------------------------------------------- stuck process: the one restart allowed
    // First, while nothing has printed yet: a due restart rightly waits for 5 quiet minutes.
    if (want('stuck')) {
      const before = await pid();
      const starts = childStarts();
      relay.mode = '503';
      for (const s of relay.ws) s.destroy();
      await waitFor(() => childStarts() > starts, 60000, 'a supervised restart');
      const exit = bridge.events('supervisor.child_exit').at(-1) ?? '';
      relay.mode = 'up';
      await waitFor(connected, 40000, 'connected after restart');
      await sleep(3000);
      const prev = bridge.events('app.previous_run').at(-1) ?? '';
      record(
        'stuck: a fresh process reaches the cloud, this one cannot → exactly one supervised restart',
        childStarts() === starts + 1 && /code=75/.test(exit) && /ended=watchdog/.test(prev) && (await pid()) !== before,
        `${bridge.events('relay.watchdog.stuck').length} stuck verdict(s); supervisor: ${exit.match(/action=\S+/)?.[0]} code=75; next run says ${prev.match(/ended=\S+/)?.[0]}; back in service`
      );
    }

    // -------------------------------------------------- 7, 8: concurrency and duplicates
    if (want('concurrency')) {
      const ids = Array.from({ length: 50 }, (_, i) => `c${i}`);
      const sends = ids.map((id, i) => bridge.post('/print', { printer_id: i % 2 ? 'b' : 'a', job_id: id, payload_base64: payload(id) }));
      const dupes = ids.slice(0, 20).map((id, i) => bridge.post('/print', { printer_id: i % 2 ? 'b' : 'a', job_id: id, payload_base64: payload(id) }));
      const answers = await Promise.all([...sends, ...dupes]);
      await sleep(500);
      const printedTwice = ids.filter((id) => a.printed(id) + b.printed(id) > 1);
      const missing = ids.filter((id) => a.printed(id) + b.printed(id) === 0);
      const okCount = answers.filter((x) => x.body?.ok).length;
      record(
        '7/8: 50 simultaneous prints + 20 duplicate requests',
        printedTwice.length === 0 && missing.length === 0 && okCount === 70,
        `${ids.length - missing.length}/50 printed, ${printedTwice.length} printed twice, ${okCount}/70 answered ok (duplicates replayed, not reprinted)`
      );

      const seq = Array.from({ length: 15 }, (_, i) => `o${String(i).padStart(2, '0')}`);
      for (const id of seq) await bridge.post('/jobs', { printer_id: 'a', job_id: id, payload_base64: payload(id) });
      await waitFor(() => seq.every((id) => a.printed(id) === 1), 15000, 'ordered jobs printed');
      const got = a.order.filter((x) => x.startsWith('o'));
      record('7: queued jobs to one printer keep their order', JSON.stringify(got) === JSON.stringify(seq), `printed order ${got.join(',')}`);
    }

    // -------------------------------------------------- 1: printer off mid-print
    if (want('midprint')) {
      const before = await pid();
      a.mode = 'reset';
      const r = await bridge.post('/print', { printer_id: 'a', job_id: 'mid1', payload_base64: payload('mid1', 4_000_000) });
      a.mode = 'up';
      const next = await bridge.post('/print', { printer_id: 'a', job_id: 'mid2', payload_base64: payload('mid2') });
      record(
        '1: printer powered off during printing',
        r.body?.ok === false && r.body?.printed_certainty === 'unknown' && next.body?.ok === true && (await pid()) === before,
        `interrupted job answered ok=${r.body?.ok} reason=${r.body?.reason} certainty=${r.body?.printed_certainty} (paper may be out, so never auto-resent); next job ok=${next.body?.ok}; same process ${before}`
      );
    }

    // -------------------------------------------------- 2, 6, 10: printer unplugged, then back
    if (want('printer')) {
      const before = await pid();
      const unreachableBefore = bridge.events('printer.unreachable').length;
      await a.stop();
      await waitFor(() => bridge.events('printer.unreachable').length > unreachableBefore, 15000, 'printer.unreachable');
      const h = await bridge.health();
      const failed = await bridge.post('/print', { printer_id: 'a', job_id: 'off1', payload_base64: payload('off1') });
      const other = await bridge.post('/print', { printer_id: 'b', job_id: 'off-b', payload_base64: payload('off-b') });
      await a.start();
      await waitFor(() => bridge.events('printer.reachable').length > 0, 15000, 'printer.reachable');
      const back = await bridge.post('/print', { printer_id: 'a', job_id: 'off2', payload_base64: payload('off2') });
      record(
        '2/6/10: printer cable out, then back',
        h?.state === 'degraded' && h?.health?.printers_reachable?.down?.includes('a') && failed.body?.ok === false &&
          failed.body?.printed_certainty === 'none' && a.printed('off1') === 0 && other.body?.ok === true &&
          back.body?.ok === true && a.printed('off2') === 1 && (await pid()) === before,
        `/health state=${h?.state} down=${JSON.stringify(h?.health?.printers_reachable?.down)}; job while unplugged ok=${failed.body?.ok} certainty=${failed.body?.printed_certainty} (safe to resend); other printer ok=${other.body?.ok}; after replug ok=${back.body?.ok}; same process`
      );
    }

    // -------------------------------------------------- 9: long print
    if (want('long')) {
      b.mode = 'stall';
      b.stallMs = 4000;
      const t0 = Date.now();
      const slow = bridge.post('/jobs', { printer_id: 'b', job_id: 'long1', payload_base64: payload('long1', 4_000_000) }, 30000);
      await sleep(300);
      const quick = await bridge.post('/print', { printer_id: 'a', job_id: 'long-a', payload_base64: payload('long-a') });
      const quickMs = Date.now() - t0;
      await slow;
      await waitFor(() => b.printed('long1') === 1, 20000, 'slow job printed');
      b.mode = 'up';
      const j = await bridge.job('long1');
      record(
        '9: a long print does not hold up another printer',
        quick.body?.ok === true && quickMs < 3000 && b.printed('long1') === 1 && j?.status === 'done',
        `other printer answered in ${quickMs}ms while a 4 MB slip waited 4 s on a stalled printer; slow job ${j?.status}, printed ${b.printed('long1')}x`
      );
    }

    // -------------------------------------------------- relay job carries its attempt
    if (want('relayjob')) {
      const job = {
        type: 'print',
        job: {
          job_id: 'r1', printer_id: 'a', payload_base64: payload('r1'),
          payload_sha256: createHash('sha256').update(Buffer.from(payload('r1'), 'base64')).digest('hex'),
          attempt: 2, claim_expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      };
      relay.pending.push(job);
      for (const s of relay.ws) s.end(frame(8, Buffer.from([0x03, 0xe8]))); // let the next hello deliver it
      await waitFor(() => relay.results.some((r) => r.job_id === 'r1'), 20000, 'relay result');
      const res = relay.results.find((r) => r.job_id === 'r1');
      record(
        'relay: a cloud job prints once and its result names the attempt',
        a.printed('r1') === 1 && res.body.ok === true && res.body.attempt === 2,
        `printed ${a.printed('r1')}x, result ${JSON.stringify(res.body)}`
      );
    }

    // -------------------------------------------------- 5: backend timeout
    if (want('timeout')) {
      const before = await pid();
      const starts = childStarts();
      relay.mode = 'hang';
      for (const s of relay.ws) s.destroy();
      await waitFor(() => bridge.events('relay.watchdog.network_down').length > 0, 60000, 'network_down');
      const during = await bridge.post('/print', { printer_id: 'a', job_id: 'to1', payload_base64: payload('to1') });
      const h = await bridge.health();
      relay.mode = 'up';
      await waitFor(connected, 40000, 'reconnected after timeout');
      record(
        '5: backend accepts connections but never answers',
        during.body?.ok === true && childStarts() === starts && (await pid()) === before && bridge.events('relay.watchdog.soft_reset').length > 0,
        `local print during it ok=${during.body?.ok}; /health state=${h?.state} recovery=${h?.health?.relay?.recovery?.phase}/${h?.health?.relay?.recovery?.last_result}; soft resets ${bridge.events('relay.watchdog.soft_reset').length}; no restart; reconnected`
      );
    }

    // -------------------------------------------------- 3, 4: backend down
    if (want('down')) {
      const before = await pid();
      const starts = childStarts();
      const downBefore = bridge.events('relay.watchdog.network_down').length;
      await relay.stop();
      await waitFor(() => bridge.events('relay.watchdog.network_down').length > downBefore, 60000, 'network_down while refused');
      const during = await bridge.post('/print', { printer_id: 'b', job_id: 'dn1', payload_base64: payload('dn1') });
      await sleep(10000);
      await relay.start();
      await waitFor(connected, 40000, 'reconnected after backend came back');
      const recovered = bridge.events('relay.recovered').at(-1) ?? '';
      record(
        '3/4: backend unavailable for 25 s+, then back',
        during.body?.ok === true && childStarts() === starts && (await pid()) === before,
        `local print during outage ok=${during.body?.ok}; process kept running (no exit); ${recovered.match(/after [^{]+/)?.[0] ?? 'recovered'}`
      );
    }

    // -------------------------------------------------- Wi-Fi: everything at once
    if (want('wifi')) {
      const before = await pid();
      await relay.stop();
      await a.stop();
      await b.stop();
      await sleep(1500);
      const r = await bridge.post('/print', { printer_id: 'a', job_id: 'wifi1', payload_base64: payload('wifi1') });
      await sleep(8000);
      await a.start();
      await b.start();
      await relay.start();
      await waitFor(connected, 40000, 'cloud back after Wi-Fi');
      const ok = await waitFor(async () => {
        const x = await bridge.post('/print', { printer_id: 'b', job_id: `wifi2-${Date.now()}`, payload_base64: payload('wifi2') });
        return x.body?.ok ? x : null;
      }, 20000, 'printing after Wi-Fi');
      record(
        '3: Wi-Fi drop (cloud and printers at once), then back',
        r.body?.ok === false && r.body?.printed_certainty === 'none' && ok.body?.ok === true && (await pid()) === before,
        `job during the drop ok=${r.body?.ok} certainty=${r.body?.printed_certainty}; after: connected and printing; same process`
      );
    }

    // -------------------------------------------------- sleep / resume
    if (want('sleep')) {
      const child = await pid();
      process.kill(child, 'SIGSTOP');
      await sleep(5000);
      process.kill(child, 'SIGCONT');
      await waitFor(() => bridge.events('power.resume').length > 0, 10000, 'power.resume');
      await waitFor(connected, 20000, 'connected after resume');
      record(
        'sleep: the machine sleeps and wakes',
        (await pid()) === child && bridge.events('relay.restart').some((l) => l.includes('resumed from sleep')),
        `${(bridge.events('power.resume').at(-1) ?? '').match(/slept_ms=\d+/)?.[0]}; relay restarted in place; same process ${child}`
      );
    }

    // -------------------------------------------------- 11: killed
    if (want('kill9')) {
      const child = await pid();
      const starts = childStarts();
      const t0 = Date.now();
      process.kill(child, 'SIGKILL');
      const h = await waitFor(async () => {
        const x = await bridge.health();
        return x && x.pid !== child ? x : null;
      }, 20000, 'a new child after kill -9');
      const backMs = Date.now() - t0;
      await sleep(500);
      const prev = bridge.events('app.previous_run').at(-1) ?? '';
      record(
        '11: bridge process killed (kill -9)',
        childStarts() === starts + 1 && /ended=killed_or_crashed/.test(prev) && backMs < 10000,
        `answering /health again after ${backMs}ms as pid ${h.pid}; next run says ${prev.match(/ended=\S+/)?.[0]}; supervisor: ${(bridge.events('supervisor.child_exit').at(-1) ?? '').match(/action=\S+/)?.[0]}`
      );
    }

    // -------------------------------------------------- 12: killed with jobs pending
    if (want('pending')) {
      b.mode = 'stall';
      b.stallMs = 60000;
      await bridge.post('/jobs', { printer_id: 'b', job_id: 'p1', payload_base64: payload('p1', 4_000_000) });
      await sleep(500);
      await bridge.post('/jobs', { printer_id: 'b', job_id: 'p2', payload_base64: payload('p2') });
      await bridge.post('/jobs', { printer_id: 'b', job_id: 'p3', payload_base64: payload('p3') });
      const s1 = await bridge.job('p1');
      const s2 = await bridge.job('p2');
      const child = await pid();
      process.kill(child, 'SIGKILL');
      await b.stop();
      b.mode = 'up';
      await b.start(b.port);
      await waitFor(async () => (await bridge.health())?.pid && (await bridge.health()).pid !== child, 20000, 'restart');
      await waitFor(() => b.printed('p2') === 1 && b.printed('p3') === 1, 30000, 'pending jobs printed after restart');
      await sleep(2000);
      const p1 = await bridge.job('p1');
      const interrupted = bridge.log().split('\n').filter((l) => l.includes('p1') && /interrupt|stopped while/.test(l));
      record(
        '12: bridge killed while jobs were pending',
        s1?.status === 'printing' && s2?.status === 'queued' && b.printed('p2') === 1 && b.printed('p3') === 1 && b.printed('p1') <= 1 &&
          (p1 === null || p1.status !== 'done'),
        `before kill: p1 ${s1?.status}, p2 ${s2?.status}; after restart p2 printed ${b.printed('p2')}x, p3 ${b.printed('p3')}x, in-flight p1 printed ${b.printed('p1')}x and not resent (${p1?.status ?? 'settled'}${p1?.result?.printed_certainty ? `/${p1.result.printed_certainty}` : ''}; ${interrupted.length} log line(s))`
      );
    }

    // -------------------------------------------------- duplicate instances
    if (want('second')) {
      const { cmd, args } = bridge.command([]);
      const second = spawn(cmd, args, { env: { ...env, PRINT_BRIDGE_SUPERVISED: '' }, stdio: ['ignore', 'pipe', 'pipe'], cwd: tmpdir() });
      let out = '';
      second.stdout.on('data', (d) => (out += d));
      second.stderr.on('data', (d) => (out += d));
      const code = await new Promise((r) => second.once('exit', r));
      const still = await bridge.post('/print', { printer_id: 'a', job_id: 'dup-inst', payload_base64: payload('dup-inst') });

      const { cmd: c2, args: a2 } = bridge.command(['--supervise', '--log', join(scratch, 'second-supervisor.log')]);
      const sup2 = spawn(c2, a2, { env, stdio: 'ignore', cwd: tmpdir() });
      await waitFor(() => existsSync(join(scratch, 'second-supervisor.log')) && readFileSync(join(scratch, 'second-supervisor.log'), 'utf8').includes('supervisor.standby'), 20000, 'second supervisor standby');
      sup2.kill('SIGTERM');
      record(
        'second copy: a bridge or supervisor started beside a running one leaves it alone',
        code === 3 && /already running/.test(out) && still.body?.ok === true,
        `second bridge exited ${code} ("already running"); second supervisor stood by; first kept printing (ok=${still.body?.ok})`
      );
    }

    // -------------------------------------------------- health reaches the cloud
    if (want('heartbeat')) {
      await waitFor(() => relay.lastHealth, 10000, 'health in heartbeat');
      record(
        'heartbeat carries the same health block',
        typeof relay.lastHealth.state === 'string' && relay.lastHealth.supervised === 'self',
        `state=${relay.lastHealth.state} restarts=${JSON.stringify(relay.lastHealth.restarts)} previous_run=${relay.lastHealth.previous_run?.ended}`
      );
    }

    // -------------------------------------------------- the log tells the story; no crash lines
    const log = bridge.log();
    const bad = log.split('\n').filter((l) => /event=(process\.uncaught_exception|process\.unhandled_rejection|relay\.loop\.exited|supervisor\.crash_loop)/.test(l));
    record('log: no uncaught exceptions, unhandled rejections, dead relay loops or crash loops', bad.length === 0, bad.length ? bad.slice(0, 3).join(' | ') : `${log.split('\n').length} log lines checked`);
    const leaked = log.includes('drill-token-secret');
    record('log: the bearer token never appears', !leaked, leaked ? 'token found in log' : 'not present');
  } catch (err) {
    record('drill aborted', false, err instanceof Error ? err.message : String(err));
  } finally {
    // -------------------------------------------------- a deliberate stop ends everything cleanly
    bridge.sup?.kill('SIGTERM');
    const ended = await Promise.race([bridge.supExit, sleep(15000).then(() => null)]);
    record('stop: SIGTERM to the supervisor stops the bridge and the supervisor', ended?.code === 0, `supervisor exited ${JSON.stringify(ended)}`);
    await relay.stop().catch(() => undefined);
    await a.stop().catch(() => undefined);
    await b.stop().catch(() => undefined);
    const failed = results.filter((r) => !r.pass);
    console.log(`\n${results.length - failed.length}/${results.length} passed. Log: ${logFile}`);
    if (!KEEP && failed.length === 0) rmSync(scratch, { recursive: true, force: true });
    process.exit(failed.length === 0 ? 0 : 1);
  }
}

void main();
