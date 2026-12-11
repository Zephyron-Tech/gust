import { describe, expect, it } from 'vitest';

import { contentSecurityPolicy } from './proxy';

describe('contentSecurityPolicy', () => {
  it('locks scripts to the nonce in production', () => {
    const csp = contentSecurityPolicy('abc', false, true);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('upgrade-insecure-requests');
  });

  it('allows eval and the HMR socket only in development', () => {
    const csp = contentSecurityPolicy('abc', true, false);
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' ws:");
    expect(csp).not.toContain('upgrade-insecure-requests');
  });
});
