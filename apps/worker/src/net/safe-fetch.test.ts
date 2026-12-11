import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { checkDestination, isDeniedAddress, OutboundRefused, safeFetch, textOnly } from './safe-fetch';

const refused = async (url: string, policy = {}) => {
  const e = await checkDestination(url, policy).catch((x: unknown) => x);
  return e instanceof OutboundRefused ? e.reason : 'allowed';
};

describe('isDeniedAddress', () => {
  it('denies private, loopback, link-local and mapped addresses', () => {
    for (const a of ['10.1.2.3', '127.0.0.1', '172.20.0.5', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1'])
      expect(isDeniedAddress(a), a).toBe(true);
  });
  it('allows public addresses', () => {
    for (const a of ['1.1.1.1', '162.159.135.232', '2606:4700::1111']) expect(isDeniedAddress(a), a).toBe(false);
  });
});

describe('checkDestination', () => {
  const resolve = (ips: string[]) => async () => ips;

  it('needs https, no credentials, a normal port', async () => {
    expect(await refused('http://example.com/x', { resolve: resolve(['1.1.1.1']) })).toBe('scheme');
    expect(await refused('https://u:p@example.com/x', { resolve: resolve(['1.1.1.1']) })).toBe('credentials');
    expect(await refused('https://example.com:22/x', { resolve: resolve(['1.1.1.1']) })).toBe('port');
    expect(await refused('not a url')).toBe('invalid_url');
    expect(await refused('https://example.com/x', { resolve: resolve(['1.1.1.1']) })).toBe('allowed');
  });

  it('refuses a name with any private address (DNS rebinding)', async () => {
    expect(await refused('https://example.com/x', { resolve: resolve(['1.1.1.1', '10.0.0.5']) })).toBe('denied_address');
    expect(await refused('https://127.0.0.1/x')).toBe('denied_address');
    expect(await refused('https://example.com/x', { resolve: resolve([]) })).toBe('unresolvable');
  });

  it('lets an allowed host be private and plain http', async () => {
    expect(await refused('http://receiver:8080/x', { allow: ['receiver'], resolve: resolve(['172.18.0.4']) })).toBe('allowed');
  });
});

describe('safeFetch', () => {
  it('does not follow redirects and returns a short text excerpt', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/' });
        res.end();
      } else {
        res.writeHead(200);
        res.end(`ok\u0000\u0007${'x'.repeat(2000)}`);
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const policy = { allow: ['127.0.0.1'] };
    try {
      const redirect = await safeFetch(`http://127.0.0.1:${port}/redirect`, {}, policy);
      expect(redirect.status).toBe(302);
      const ok = await safeFetch(`http://127.0.0.1:${port}/`, { body: 'hi' }, policy);
      expect(ok.ok).toBe(true);
      expect(ok.excerpt.startsWith('okx')).toBe(true);
      expect(ok.excerpt.length).toBeLessThanOrEqual(512);
    } finally {
      server.close();
    }
  });

  it('refuses loopback without the allow list, sending nothing', async () => {
    await expect(safeFetch('http://127.0.0.1:9/', {}, {})).rejects.toBeInstanceOf(OutboundRefused);
  });

  it('keeps tab and newline in the excerpt', () => {
    expect(textOnly('a\tb\nc\u0001')).toBe('a\tb\nc');
  });
});
