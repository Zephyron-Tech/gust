import { describe, expect, it } from 'vitest';

import { databaseOf, domainOf, domainsOf, hostFromRule, isObservedDir, OBSERVED_ROOTS, portOf, STACK_NAME } from './observed';

describe('isObservedDir', () => {
  it('accepts folders under the observed root', () => {
    expect(OBSERVED_ROOTS).toEqual(['/opt/docker']);
    expect(isObservedDir('/opt/docker/authentik')).toBe(true);
    expect(isObservedDir('/opt/docker/outline/sub')).toBe(true);
  });

  it('refuses Gust itself and anything outside the roots', () => {
    expect(isObservedDir('/opt/gust')).toBe(false);
    expect(isObservedDir('/opt/docker2/x')).toBe(false);
    expect(isObservedDir('/opt/docker/../gust')).toBe(false);
    expect(isObservedDir(undefined)).toBe(false);
  });
});

describe('STACK_NAME', () => {
  it('takes Compose project names only', () => {
    expect(STACK_NAME.test('uptime-kuma')).toBe(true);
    expect(STACK_NAME.test('a_b1')).toBe(true);
    expect(STACK_NAME.test('../gust')).toBe(false);
    expect(STACK_NAME.test('Outline')).toBe(false);
    expect(STACK_NAME.test('')).toBe(false);
  });
});

describe('hostFromRule and domainOf', () => {
  it('reads the first host of a Traefik rule', () => {
    expect(hostFromRule('Host(`auth.zephyron.tech`)')).toBe('auth.zephyron.tech');
    expect(hostFromRule('Host(`a.cz`) || Host(`b.cz`)')).toBe('a.cz');
    expect(hostFromRule('PathPrefix(`/x`)')).toBeNull();
  });

  it('finds the domain among router labels', () => {
    expect(
      domainOf({
        'traefik.enable': 'true',
        'traefik.http.routers.wiki.rule': 'Host(`wiki.zephyron.tech`)',
      }),
    ).toBe('wiki.zephyron.tech');
    expect(domainOf({ 'traefik.enable': 'true' })).toBeNull();
  });

  it('collects every host once', () => {
    expect(
      domainsOf({
        'traefik.http.routers.a.rule': 'Host(`a.cz`) || Host(`b.cz`)',
        'traefik.http.routers.b.rule': 'Host(`a.cz`)',
      }),
    ).toEqual(['a.cz', 'b.cz']);
  });
});

describe('portOf', () => {
  it('reads the Traefik service port', () => {
    expect(portOf({ 'traefik.http.services.x.loadbalancer.server.port': '3000' })).toBe(3000);
    expect(portOf({ 'traefik.http.services.x.loadbalancer.server.port': 'abc' })).toBeNull();
    expect(portOf({})).toBeNull();
  });
});

describe('databaseOf', () => {
  it('recognises database images', () => {
    expect(databaseOf('postgres:17-alpine')).toBe('postgres');
    expect(databaseOf('docker.io/library/postgres:15')).toBe('postgres');
    expect(databaseOf('mariadb:11')).toBe('mysql');
    expect(databaseOf('redis:7-alpine')).toBe('redis');
    expect(databaseOf('ghcr.io/zephyron-tech/orbit-api:latest')).toBeNull();
    expect(databaseOf('postgres-exporter')).toBe('postgres');
  });
});

describe('removeObserved', () => {
  it('refuses a name that is not a Compose project name', async () => {
    const { removeObserved } = await import('./observed');
    expect(await removeObserved('../gust', true)).toBeNull();
    expect(await removeObserved('Gust', false)).toBeNull();
  });
});
