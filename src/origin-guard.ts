import type { IncomingMessage } from 'node:http';
import { isPrivateIpv4 } from './lan.js';

/**
 * Who may drive this bridge from a browser, and which printer ports an ad-hoc target may name.
 *
 * Before this, every response carried `Access-Control-Allow-Origin: *` and no route looked at
 * `Origin`. So ANY web page open in a browser on a till — an ad, a link in a chat, a compromised
 * site — could post print jobs and, through the ad-hoc `{ip, port}` target, send raw bytes to any
 * port on any private address in the venue. `isDialableTarget` kept it inside RFC1918 space; it
 * did not keep it to printers (audit R-NOTIFY-SEC-05).
 *
 * Browsers attach `Origin` to every cross-origin request, including the form-style POST that skips
 * a preflight, so refusing a foreign `Origin` on the server is what actually stops the request —
 * withholding the CORS header alone would only hide the answer from the page, after the printer
 * had already printed. A request with no `Origin` is not a browser's cross-origin request (curl,
 * the Flutter POS, a native wrapper) and is left to the token check exactly as before.
 */

/** The deployed POS. A till reaches its own bridge from this origin, over loopback. */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = ['https://pos.hankha.la'];

/**
 * Raw ESC/POS-over-TCP printers listen on 9100 (multi-port print servers on 9100-9109); 515 is
 * LPD and 631 IPP. An ad-hoc target outside these needs a registry entry, or the port added to
 * PRINT_BRIDGE_ALLOWED_PORTS.
 */
export const DEFAULT_PRINTER_PORTS: readonly number[] = [
  ...Array.from({ length: 10 }, (_, i) => 9100 + i),
  515,
  631,
];

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * `PRINT_BRIDGE_ALLOWED_ORIGINS` adds origins (a staging POS, a kiosk wrapper); a lone `*`
 * restores the old open policy for a site that needs it while its real origin is found.
 * Read per request, like PRINT_BRIDGE_TOKEN, so tests and a restarted service agree.
 */
function configuredOrigins(): { any: boolean; origins: Set<string> } {
  const extra = splitList(process.env.PRINT_BRIDGE_ALLOWED_ORIGINS);
  const origins = new Set<string>();
  for (const o of [...DEFAULT_ALLOWED_ORIGINS, ...extra]) {
    const normalized = normalizeOrigin(o);
    if (normalized) origins.add(normalized);
  }
  return { any: extra.includes('*'), origins };
}

/** `localhost`, any 127/8 address or `::1`: a page served from this machine's own loopback. */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The bridge's own page, opened from another till by IP (`http://192.168.1.10:9200/`), sends its
 * own origin on every POST. That is same-origin and must pass. Only an IP literal counts: a
 * DNS-rebinding page is also "same origin" with the Host it sent, but its Host is the attacker's
 * NAME, never an address.
 */
function isSameOriginByAddress(origin: URL, req: IncomingMessage): boolean {
  const host = req.headers.host?.trim().toLowerCase();
  if (!host || origin.host.toLowerCase() !== host) return false;
  return isLoopbackHostname(origin.hostname) || isPrivateIpv4(origin.hostname);
}

export type OriginVerdict = 'absent' | 'allowed' | 'refused';

export function originVerdict(req: IncomingMessage): OriginVerdict {
  const raw = req.headers.origin;
  if (raw === undefined) return 'absent';
  // `null` is a sandboxed iframe, a file:// page or a redirect chain: never one of ours.
  if (raw === 'null' || raw === '') return 'refused';
  let origin: URL;
  try {
    origin = new URL(raw);
  } catch {
    return 'refused';
  }
  const { any, origins } = configuredOrigins();
  if (any) return 'allowed';
  if (isLoopbackHostname(origin.hostname)) return 'allowed'; // local dev servers, our own page
  if (origins.has(origin.origin)) return 'allowed';
  if (isSameOriginByAddress(origin, req)) return 'allowed';
  return 'refused';
}

/**
 * The value for `Access-Control-Allow-Origin`, or null to send none.
 *
 * `*` only when the request names no origin: that is never a browser's cross-origin request, so
 * the header changes nothing for it, and keeping it spares every non-browser client a behaviour
 * change. An allowed origin is echoed (with `Vary: Origin`); a refused one gets no grant at all.
 */
export function corsAllowOrigin(req: IncomingMessage): string | null {
  const verdict = originVerdict(req);
  if (verdict === 'absent') return '*';
  if (verdict === 'allowed') return req.headers.origin ?? null;
  return null;
}

function configuredPorts(): { any: boolean; ports: Set<number> } {
  const ports = new Set<number>(DEFAULT_PRINTER_PORTS);
  let any = false;
  for (const entry of splitList(process.env.PRINT_BRIDGE_ALLOWED_PORTS)) {
    if (entry === '*') {
      any = true;
      continue;
    }
    const range = /^(\d{1,5})-(\d{1,5})$/.exec(entry);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      // A typo like 9100-91000 must not open every port above 9100.
      if (from > 0 && to < 65536 && from <= to && to - from <= 100) {
        for (let p = from; p <= to; p++) ports.add(p);
      }
      continue;
    }
    const single = Number(entry);
    if (Number.isInteger(single) && single > 0 && single < 65536) ports.add(single);
  }
  return { any, ports };
}

/**
 * May an AD-HOC target (an address the registry does not hold) be dialed on this port?
 * Registry entries are operator-configured and are not limited by this.
 */
export function isAllowedPrinterPort(port: number): boolean {
  const { any, ports } = configuredPorts();
  return any || ports.has(port);
}
