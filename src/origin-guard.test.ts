import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { isAllowedPrinterPort } from './origin-guard.js';
import { resetRegistryCache } from './registry.js';
import { createBridgeServer } from './server.js';

/*
 * Audit R-NOTIFY-SEC-05: the bridge answered every origin with `Access-Control-Allow-Origin: *`
 * and dialed any port an ad-hoc target named, so any web page open on a till could print, and
 * could push raw bytes at any port on the venue network. Its own file (so its own process): the
 * queue is a per-process singleton bound to the state directory at first use.
 */

let stateDir = '';
let bridge: Server;
let port = 0;

interface Answer {
  status: number;
  json: any;
  headers: IncomingHttpHeaders;
}

/** Raw `http.request`, because `fetch` will not let a test set `Origin` or `Host` freely. */
function call(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* the page */
          }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

before(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'hankha-origin-'));
  process.env.PRINT_BRIDGE_STATE_DIR = stateDir;
  process.env.PRINT_BRIDGE_SEND_TIMEOUT_MS = '300';
  resetRegistryCache();
  bridge = createBridgeServer();
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', () => resolve()));
  const address = bridge.address();
  if (typeof address === 'string' || address === null) throw new Error('no port');
  port = address.port;
});

after(() => {
  bridge.close();
  delete process.env.PRINT_BRIDGE_STATE_DIR;
  delete process.env.PRINT_BRIDGE_SEND_TIMEOUT_MS;
  rmSync(stateDir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.PRINT_BRIDGE_ALLOWED_ORIGINS;
  delete process.env.PRINT_BRIDGE_ALLOWED_PORTS;
});

const job = { target: { ip: '192.168.1.50', port: 9100 }, payload_base64: Buffer.from('hi').toString('base64') };

describe('origin gate', () => {
  it('refuses a print job from a foreign web page, before anything is queued', async () => {
    const res = await call('POST', '/jobs', { headers: { Origin: 'https://evil.example' }, body: job });
    assert.equal(res.status, 403);
    assert.equal(res.json.reason, 'origin-not-allowed');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  it('refuses the preflight from a foreign page too', async () => {
    const res = await call('OPTIONS', '/jobs', { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  it('refuses the opaque `null` origin (sandboxed iframe, file:// page)', async () => {
    const res = await call('POST', '/probe', { headers: { Origin: 'null' }, body: { ip: '192.168.1.50' } });
    assert.equal(res.status, 403);
  });

  it('grants the deployed POS, echoing its origin rather than `*`', async () => {
    const res = await call('OPTIONS', '/jobs', { headers: { Origin: 'https://pos.hankha.la' } });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], 'https://pos.hankha.la');
    assert.equal(res.headers.vary, 'Origin');
  });

  it('grants a local dev server on any port', async () => {
    const res = await call('OPTIONS', '/jobs', { headers: { Origin: 'http://localhost:3101' } });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], 'http://localhost:3101');
  });

  it('lets the bridge page opened by LAN address post to itself', async () => {
    const res = await call('OPTIONS', '/printers', {
      headers: { Origin: 'http://192.168.1.10:9200', Host: '192.168.1.10:9200' },
    });
    assert.equal(res.status, 204);
  });

  it('does not treat a rebinding page as same-origin (its Host is a name, not an address)', async () => {
    const res = await call('POST', '/jobs', {
      headers: { Origin: 'http://attacker.example:9200', Host: 'attacker.example:9200' },
      body: job,
    });
    assert.equal(res.status, 403);
  });

  it('honours PRINT_BRIDGE_ALLOWED_ORIGINS for another POS origin', async () => {
    process.env.PRINT_BRIDGE_ALLOWED_ORIGINS = 'https://pos-uat.example';
    const res = await call('OPTIONS', '/jobs', { headers: { Origin: 'https://pos-uat.example' } });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], 'https://pos-uat.example');
  });

  it('leaves a request with no Origin (curl, a native app) to the token check as before', async () => {
    const res = await call('OPTIONS', '/jobs');
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], '*');
  });

  it('keeps /health answering a foreign page, but without a CORS grant it could read', async () => {
    const res = await call('GET', '/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });
});

describe('ad-hoc target ports', () => {
  it('refuses a job aimed at a non-printer port', async () => {
    const res = await call('POST', '/jobs', { body: { ...job, target: { ip: '192.168.1.1', port: 80 } } });
    assert.equal(res.status, 400);
    assert.equal(res.json.reason, 'port-not-allowed');
  });

  it('refuses the legacy /print route on a non-printer port', async () => {
    const res = await call('POST', '/print', { body: { ip: '192.168.1.1', port: 22, payload_base64: 'aGk=' } });
    assert.equal(res.status, 400);
    assert.equal(res.json.reason, 'port-not-allowed');
  });

  it('refuses a probe or a subnet scan on a non-printer port', async () => {
    const probe = await call('POST', '/probe', { body: { ip: '192.168.1.1', port: 445 } });
    assert.equal(probe.status, 400);
    assert.equal(probe.json.reason, 'port-not-allowed');
    const scan = await call('POST', '/scan', { body: { port: 3389 } });
    assert.equal(scan.status, 400);
    assert.equal(scan.json.reason, 'port-not-allowed');
  });

  it('still accepts a job on 9100 (it is queued, whatever the printer then does)', async () => {
    const res = await call('POST', '/jobs', { body: job });
    assert.notEqual(res.status, 400);
    assert.notEqual(res.status, 403);
  });

  it('accepts an extra port once the operator adds it', async () => {
    process.env.PRINT_BRIDGE_ALLOWED_PORTS = '6101, 9200-9201';
    assert.equal(isAllowedPrinterPort(6101), true);
    assert.equal(isAllowedPrinterPort(9201), true);
    assert.equal(isAllowedPrinterPort(80), false);
  });

  it('ignores an absurd range rather than opening every port in it', () => {
    process.env.PRINT_BRIDGE_ALLOWED_PORTS = '1-65535';
    assert.equal(isAllowedPrinterPort(22), false);
    assert.equal(isAllowedPrinterPort(9100), true);
  });
});
