import { describe, expect, it } from 'vitest';

import { hit, rateLimit, requestIp } from './rate-limit';

describe('hit', () => {
  it('allows max requests per window, then refuses until the window ends', () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(hit('t1', 'a', 3, 60_000, t + i).ok).toBe(true);
    const over = hit('t1', 'a', 3, 60_000, t + 10);
    expect(over.ok).toBe(false);
    expect(over.retryAfter).toBe(60);
    expect(hit('t1', 'b', 3, 60_000, t + 10).ok).toBe(true);
    expect(hit('t1', 'a', 3, 60_000, t + 60_000).ok).toBe(true);
  });
});

describe('rateLimit', () => {
  it('answers 429 with Retry-After past the limit', () => {
    const req = new Request('http://gust.test/api/deploy', { headers: { 'x-real-ip': '203.0.113.9' } });
    expect(rateLimit(req, 't2', 1)).toBeNull();
    const res = rateLimit(req, 't2', 1);
    expect(res?.status).toBe(429);
    expect(res?.headers.get('retry-after')).toBeTruthy();
  });

  it('reads the first forwarded address', () => {
    expect(requestIp(new Request('http://x', { headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } }))).toBe('198.51.100.1');
    expect(requestIp(new Request('http://x'))).toBe('unknown');
  });
});
