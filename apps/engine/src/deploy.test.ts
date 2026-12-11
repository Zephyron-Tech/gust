import { describe, expect, it } from 'vitest';

import { appHostLimits } from './deploy';

describe('appHostLimits', () => {
  it('drops every capability and adds back a short list', () => {
    const h = appHostLimits({ cpu: 0.5, memoryMb: 128 });
    expect(h.CapDrop).toEqual(['ALL']);
    expect(h.CapAdd).not.toContain('NET_RAW');
    expect(h.CapAdd).not.toContain('SYS_ADMIN');
    expect(h.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(h.PidsLimit).toBeGreaterThan(0);
  });

  it('uses the service limits', () => {
    const h = appHostLimits({ cpu: 0.5, memoryMb: 128 });
    expect(h.NanoCpus).toBe(500_000_000);
    expect(h.Memory).toBe(128 * 1024 * 1024);
    expect(h.MemorySwap).toBe(h.Memory);
  });

  it('falls back to defaults when a service has none', () => {
    const h = appHostLimits({ cpu: 0, memoryMb: Number.NaN });
    expect(h.NanoCpus).toBe(1_000_000_000);
    expect(h.Memory).toBe(512 * 1024 * 1024);
  });
});
