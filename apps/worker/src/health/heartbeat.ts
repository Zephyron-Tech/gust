// Dead-man switch. Every HEALTHCHECK_EVERY_S (5 minutes) the worker pings
// HEALTHCHECKS_URL, a healthchecks.io check, but only when engine, Postgres and
// Traefik answer; otherwise it pings <url>/fail with what is wrong. When the
// worker, the host or its network is down no ping arrives, and healthchecks.io
// alerts after the grace time. Uptime Kuma runs on the same server, so it cannot
// be this switch. Setup: docs/monitoring.md.
import { safeFetch } from '../net/safe-fetch';
import type { Probe } from './checks';

export function heartbeatUrl(base: string, p: Probe): string {
  const ok = p.engine && p.postgres && p.traefik === true;
  return ok ? base : `${base.replace(/\/+$/, '')}/fail`;
}

export async function sendHeartbeat(p: Probe, log: (line: string) => void): Promise<void> {
  const base = process.env.HEALTHCHECKS_URL?.trim();
  if (!base) return;
  const url = heartbeatUrl(base, p);
  const failing = url !== base;
  try {
    // healthchecks.io shows the request body with the ping: the reasons, never secrets.
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: failing ? p.failures.join('\n').slice(0, 2000) : 'ok',
    });
    if (!res.ok) log(`heartbeat: HTTP ${res.status}`);
    else if (failing) log(`heartbeat: reported failure (${p.failures.join('; ')})`);
  } catch (e) {
    log(`heartbeat failed: ${(e as Error).message}`);
  }
}
