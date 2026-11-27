import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type LogRecord, setLogSink } from './log.js';

/*
 * The two relay changes behind the 2026-11-27 fix, run against a fake API:
 *
 *  - after a working session drops, the socket is dialled again at once instead of the loop first
 *    sitting through a 25 s long-poll (every drop that day was logged as "down 26s");
 *  - `restartRelay` replaces the loop in place — the old one stops (sockets closed, hanging poll
 *    aborted) before the new one starts, so two loops never claim work at once.
 *
 * Own file: the relay loop's state is module-global.
 */
process.env.PRINT_BRIDGE_STATE_DIR = mkdtempSync(join(tmpdir(), 'hankha-bridge-restart-'));
process.env.PRINT_BRIDGE_RELAY_TRANSPORT = 'auto';
process.env.PRINT_BRIDGE_HEARTBEAT_MS = '200';
process.env.PRINT_BRIDGE_FLAP_SESSION_MS = '300';
process.env.PRINT_BRIDGE_LOG_LEVEL = 'debug';

const records: LogRecord[] = [];
setLogSink((r) => records.push(r));
const events = (name: string) => records.filter((r) => r.event === name);

let server: Server;
const open = new Set<Socket>();
let maxOpen = 0;
let upgrades = 0;
let polls = 0;
let pollMode: 'hang' | '204' = '204';
const requestIds: string[] = [];

const waitFor = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

after(() => {
  for (const s of open) s.destroy();
  server?.closeAllConnections?.();
  server?.close();
  setTimeout(() => process.exit(0), 100).unref();
});

describe('relay restart and redial', () => {
  it('redials the websocket straight away after a working session drops — no 25 s long-poll first', async () => {
    server = createServer((req, res) => {
      const id = req.headers['x-request-id'];
      if (typeof id === 'string') requestIds.push(id);
      if (req.url?.includes('/bridge/heartbeat')) {
        res.writeHead(200).end();
        return;
      }
      if (req.url?.includes('/bridge/work')) {
        polls += 1;
        if (pollMode === 'hang') return;
        setTimeout(() => res.writeHead(204).end(), 30);
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket: Socket) => {
      upgrades += 1;
      open.add(socket);
      maxOpen = Math.max(maxOpen, open.size);
      socket.on('close', () => open.delete(socket));
      // Read (and drop) what the bridge sends, or its FIN is never seen: 'end' only fires once the
      // readable side has been drained. And an upgraded server socket is half-open: a real API
      // closes its own half once the client's FIN arrives.
      socket.resume();
      socket.on('end', () => {
        open.delete(socket);
        socket.destroy();
      });
      socket.on('error', () => undefined);
      const key = req.headers['sec-websocket-key'] as string;
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      // The first session works for a while, then the network drops it (a 1006 like the venue's).
      if (upgrades === 1) setTimeout(() => socket.resetAndDestroy(), 700);
    });
    const port = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    );
    process.env.PRINT_BRIDGE_RELAY_URL = `http://127.0.0.1:${port}`;
    const { loadState, saveState } = await import('./identity.js');
    saveState({ ...loadState(), bridge_id: '24', token: 'restart-secret' });

    const relay = await import('./relay.js');
    relay.startRelay();
    await waitFor(() => upgrades >= 2 && relay.relayStatus().connected);

    assert.equal(events('relay.ws.redial').length, 1, 'redialled once');
    assert.equal(polls, 0, 'never fell back to the long-poll');
    const recovered = events('relay.recovered').at(-1);
    assert.equal(recovered?.fields.transport, 'websocket');
    assert.ok(Number(recovered?.fields.down_ms) < 3000, `down for ${recovered?.fields.down_ms}ms, not ~26 s`);
  });

  it('restartRelay replaces the loop in place, never running two at once', async () => {
    const relay = await import('./relay.js');
    const before = upgrades;
    assert.equal(await relay.restartRelay('test'), true);
    await waitFor(() => upgrades > before && relay.relayStatus().connected);
    assert.equal(events('relay.loop.stopped').length, 1, 'the old loop said it stopped');
    assert.equal(events('relay.loop.exited').length, 0, 'and did not report itself as dead');
    assert.equal(events('relay.restarted').length, 1);
    assert.equal(relay.isRelayRunning(), true);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(maxOpen <= 2, `at most the closing and the new socket overlap (saw ${maxOpen})`);
    assert.equal(open.size, 1, "exactly one live socket afterwards");
  });

  it('aborts a hanging long-poll instead of waiting it out', async () => {
    const relay = await import('./relay.js');
    process.env.PRINT_BRIDGE_RELAY_TRANSPORT = 'poll';
    pollMode = 'hang';
    await relay.restartRelay('switch to poll');
    await waitFor(() => polls > 0);
    const started = Date.now();
    assert.equal(await relay.restartRelay('stuck poll'), true);
    assert.ok(Date.now() - started < 3000, `restart took ${Date.now() - started}ms`);
    assert.equal(relay.isRelayRunning(), true);
  });

  it('refuses a second restart while one is in progress', async () => {
    const relay = await import('./relay.js');
    const [a, b] = await Promise.all([relay.restartRelay('one'), relay.restartRelay('two')]);
    assert.deepEqual([a, b].sort(), [false, true]);
  });

  it('labels every relay request with an X-Request-Id, and never logs the token', () => {
    assert.ok(requestIds.length > 0);
    for (const id of requestIds) assert.match(id, /^br-[0-9a-f]{16}$/);
    assert.equal(JSON.stringify(records).includes('restart-secret'), false);
  });
});
