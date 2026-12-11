// The one way the worker sends to a URL someone configured: the Discord webhook,
// the healthchecks.io ping and any other webhook. Such a URL comes from .env or
// the UI, so it must not reach Gust's own network (Postgres, the engine, the
// Docker socket proxy) or follow a redirect there.
//
//   1. https only (http when the policy allows it), no user:password in the URL,
//      port 443, 80 (with http) or 1024 and up;
//   2. the host is resolved once; when any address is private, loopback,
//      link-local or otherwise reserved the request is refused, unless the host
//      is in the allow list (GUST_OUTBOUND_ALLOW, for a receiver on the same host);
//   3. the socket connects to that checked address only (no second DNS lookup,
//      so DNS rebinding cannot swap it); the hostname stays the Host header and
//      the TLS name, and certificates are always verified;
//   4. redirects are never followed: a 3xx is returned as it is;
//   5. 10 s for the whole exchange, 5 s to connect;
//   6. at most 64 KiB of the answer is read, and only 512 bytes reach the caller.
//
// Errors never contain the URL: webhook URLs carry their token in the path.
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export const CONNECT_TIMEOUT_MS = 5_000;
export const TIMEOUT_MS = 10_000;
export const READ_CAP_BYTES = 64 * 1024;
export const EXCERPT_BYTES = 512;

const DENY = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  '64:ff9b::/96',
  '100::/64',
  '2001:db8::/32',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
];

const denied = new BlockList();
for (const cidr of DENY) {
  const [net, bits] = cidr.split('/') as [string, string];
  denied.addSubnet(net, Number(bits), isIP(net) === 6 ? 'ipv6' : 'ipv4');
}

/** True when an address is one a webhook must never reach (IPv4-mapped IPv6 is checked as IPv4). */
export function isDeniedAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return denied.check(mapped, 'ipv4');
  return denied.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export type OutboundPolicy = {
  /** Allow plain http (a local test receiver). */
  allowHttp?: boolean;
  /** Hosts (lower case, no port) exempt from the private address rule. */
  allow?: readonly string[];
  /** Test seam: resolves a host to its addresses. */
  resolve?: (host: string) => Promise<string[]>;
};

/** The policy from the environment: GUST_OUTBOUND_ALLOW=host,host lets those hosts be private and plain http. */
export function envPolicy(): OutboundPolicy {
  const allow = (process.env.GUST_OUTBOUND_ALLOW ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return { allow, allowHttp: allow.length > 0 };
}

export type RefusedReason = 'invalid_url' | 'scheme' | 'credentials' | 'port' | 'unresolvable' | 'denied_address';

export class OutboundRefused extends Error {
  constructor(readonly reason: RefusedReason) {
    super(`outbound request refused: ${reason.replace('_', ' ')}`);
  }
}

export class OutboundFailed extends Error {
  constructor(readonly kind: 'timeout' | 'network') {
    super(kind === 'timeout' ? 'the request timed out' : 'the request failed');
  }
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Checks a URL against the rules and returns it with the one address the socket may use. */
export async function checkDestination(raw: string, policy: OutboundPolicy = {}): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundRefused('invalid_url');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowed = policy.allow?.includes(host) ?? false;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (policy.allowHttp || allowed))) throw new OutboundRefused('scheme');
  if (url.username || url.password) throw new OutboundRefused('credentials');
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (port !== 443 && port !== 80 && port < 1024) throw new OutboundRefused('port');
  if (!host) throw new OutboundRefused('invalid_url');

  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    addresses = await (policy.resolve ?? defaultResolve)(host).catch(() => []);
    if (addresses.length === 0) throw new OutboundRefused('unresolvable');
  }
  if (!allowed && addresses.some(isDeniedAddress)) throw new OutboundRefused('denied_address');
  return { url, address: addresses[0] as string };
}

function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address) === 6 ? 6 : 4;
  return ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  }) as unknown as LookupFunction;
}

/** Drops control characters except tab, newline and carriage return. */
export function textOnly(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127)) out += ch;
  }
  return out;
}

export type SafeResponse = { status: number; ok: boolean; excerpt: string };

export type SafeInit = {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

/** One request under the rules above. Throws OutboundRefused (nothing sent) or OutboundFailed. */
export async function safeFetch(raw: string, init: SafeInit = {}, policy: OutboundPolicy = envPolicy()): Promise<SafeResponse> {
  const { url, address } = await checkDestination(raw, policy);
  const https = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const totalMs = Math.min(init.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS);
  const body = init.body;
  return new Promise<SafeResponse>((resolve, reject) => {
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const end = () => {
      for (const t of timers) clearTimeout(t);
      req.destroy();
    };
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      end();
      reject(e);
    };
    const onResponse = (res: IncomingMessage) => {
      const kept: Buffer[] = [];
      let keptBytes = 0;
      let read = 0;
      const done = () => {
        if (settled) return;
        settled = true;
        end();
        const status = res.statusCode ?? 0;
        const text = Buffer.concat(kept).toString('utf8').replace(/�$/, '');
        resolve({ status, ok: status >= 200 && status < 300, excerpt: textOnly(text) });
      };
      res.on('data', (chunk: Buffer) => {
        read += chunk.byteLength;
        if (keptBytes < EXCERPT_BYTES) {
          const part = chunk.subarray(0, EXCERPT_BYTES - keptBytes);
          kept.push(part);
          keptBytes += part.byteLength;
        }
        if (read >= READ_CAP_BYTES) done();
      });
      res.on('end', done);
      res.on('error', () => fail(new OutboundFailed('network')));
    };
    const options = {
      method: init.method ?? (body === undefined ? 'GET' : 'POST'),
      protocol: url.protocol,
      hostname: host,
      port: url.port === '' ? (https ? 443 : 80) : Number(url.port),
      path: `${url.pathname}${url.search}`,
      headers: {
        'user-agent': 'gust-worker',
        ...init.headers,
        ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
      },
      lookup: pinnedLookup(address),
      agent: false as const,
      ...(https && !isIP(host) ? { servername: host } : {}),
    };
    const req = https ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
    req.on('socket', (socket) => {
      const t = setTimeout(() => fail(new OutboundFailed('timeout')), Math.min(CONNECT_TIMEOUT_MS, totalMs));
      timers.push(t);
      socket.once(https ? 'secureConnect' : 'connect', () => clearTimeout(t));
    });
    timers.push(setTimeout(() => fail(new OutboundFailed('timeout')), totalMs));
    req.on('error', () => fail(new OutboundFailed('network')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}
