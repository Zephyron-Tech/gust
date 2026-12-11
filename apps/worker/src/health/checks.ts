// What the worker checks about Gust and its host, and the alerts that follow:
// engine, Postgres and Traefik answering; the disk filling up; certificates.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type PeerCertificate, connect as tlsConnect } from 'node:tls';

import { db, deployments, pool, serviceDomains, services } from '@gust/db';
import { and, eq, isNull } from 'drizzle-orm';

import { engineFetch } from '../engine';
import { alerter } from './alerter';
import { type DiskSample, diskHoursToFull, parseDiskLine } from './forecast';

type Log = (line: string) => void;

const host = () => process.env.GUST_DOMAIN ?? 'Gust';
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms))]);

export type Probe = {
  at: number;
  engine: boolean;
  postgres: boolean;
  /** null when the engine is down, which is the only way the worker reaches Traefik. */
  traefik: boolean | null;
  /** One line per failed part, for the heartbeat's /fail body and the log. */
  failures: string[];
};

/** Asks engine, Postgres and Traefik (through the engine) whether they answer. */
export async function probe(): Promise<Probe> {
  const failures: string[] = [];
  const [engine, postgres] = await Promise.all([
    withTimeout(engineFetch('/v1/monitor', { signal: AbortSignal.timeout(8000) }), 9000)
      .then(async (res) => (res.ok ? ((await res.json()) as { traefik: boolean }) : Promise.reject(new Error(`HTTP ${res.status}`))))
      .catch((e: Error) => {
        failures.push(`engine: ${e.message}`);
        return null;
      }),
    withTimeout(pool.query('select 1'), 5000)
      .then(() => true)
      .catch((e: Error) => {
        failures.push(`postgres: ${e.message}`);
        return false;
      }),
  ]);
  const traefik = engine ? engine.traefik : null;
  if (traefik === false) failures.push('traefik: no answer on /ping');
  return { at: Date.now(), engine: engine !== null, postgres, traefik, failures };
}

/** Engine, Postgres and Traefik alerts. Two minutes down before it fires. */
export async function alertOnProbe(p: Probe): Promise<void> {
  const forMs = 2 * 60_000;
  await alerter.update('engine.down', {
    active: !p.engine,
    forMs,
    fire: `🔴 Gust engine on ${host()} does not answer. Deploys and restores are on hold. Check: gust logs engine`,
    resolve: `🟢 Gust engine on ${host()} answers again.`,
  });
  await alerter.update('postgres.down', {
    active: !p.postgres,
    forMs,
    fire: `🔴 Gust Postgres on ${host()} does not answer. The UI and deploys are down. Check: gust logs postgres`,
    resolve: `🟢 Gust Postgres on ${host()} answers again.`,
  });
  // With the engine down Traefik's state is unknown: keep the alert as it is.
  if (p.traefik !== null)
    await alerter.update('traefik.down', {
      active: !p.traefik,
      forMs,
      fire: `🔴 Traefik on ${host()} does not answer: no site on this server is reachable. Check: gust logs traefik`,
      resolve: `🟢 Traefik on ${host()} answers again.`,
    });
}

// ── Disk ─────────────────────────────────────────────────────────────────

const requestsDir = () => process.env.GUST_REQUESTS_DIR ?? '/gust-requests';
// A day of samples, one a minute, about 250 bytes each.
const TAIL_BYTES = 1500 * 320;

async function readTail(file: string, bytes: number): Promise<string | null> {
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    await handle.close();
  }
}

/** The host's disk samples of the last day, oldest first, or null when the host does not sample (dev). */
export async function readDiskSamples(): Promise<DiskSample[] | null> {
  const raw = await readTail(path.join(requestsDir(), 'metrics.jsonl'), TAIL_BYTES);
  if (raw === null) return null;
  return raw
    .split('\n')
    .map(parseDiskLine)
    .filter((s): s is DiskSample => s !== null);
}

export const DISK_USAGE_FIRE = 0.85;
export const DISK_USAGE_RESOLVE = 0.8;
export const DISK_FULL_FIRE_H = 48;
export const DISK_FULL_RESOLVE_H = 72;

/** What the disk alerts decide from the samples; separate from sending, for tests. */
export function diskConditions(samples: readonly DiskSample[], now: number, firing: { usage: boolean; forecast: boolean }) {
  const last = samples[samples.length - 1];
  // The newest sample must be fresh: an old one says nothing about now.
  if (!last || now - last.ts > 10 * 60_000) return null;
  const used = last.usedGb / last.totalGb;
  const hours = diskHoursToFull(samples, now);
  return {
    used,
    hours,
    usageActive: firing.usage ? used >= DISK_USAGE_RESOLVE : used > DISK_USAGE_FIRE,
    // Too little data keeps the alert as it is rather than closing or opening it.
    forecastActive: hours === null ? firing.forecast : firing.forecast ? hours <= DISK_FULL_RESOLVE_H : hours < DISK_FULL_FIRE_H,
    freeGb: last.totalGb - last.usedGb,
  };
}

let warnedNoSamples = false;

export async function checkDisk(log: Log, now = Date.now()): Promise<void> {
  const samples = await readDiskSamples();
  if (!samples) {
    if (!warnedNoSamples) log(`disk alerts off: no ${path.join(requestsDir(), 'metrics.jsonl')} (the host samples it every minute)`);
    warnedNoSamples = true;
    return;
  }
  const c = diskConditions(samples, now, { usage: alerter.isFiring('disk.usage'), forecast: alerter.isFiring('disk.forecast') });
  if (!c) return;
  const pct = Math.round(c.used * 100);
  const free = `${c.freeGb.toFixed(1)} GB free`;
  await alerter.update('disk.usage', {
    active: c.usageActive,
    forMs: 5 * 60_000,
    fire: `🟠 Disk on ${host()} is ${pct} % full (${free}). Free space: Settings → Docker cleanup, or: docker system df`,
    resolve: `🟢 Disk on ${host()} is back to ${pct} % (${free}).`,
  });
  const hours = c.hours === null || !Number.isFinite(c.hours) ? null : Math.max(0, Math.round(c.hours));
  await alerter.update('disk.forecast', {
    active: c.forecastActive,
    forMs: 15 * 60_000,
    fire: `🟠 Disk on ${host()} fills up in about ${hours} h at the pace of the last day (${pct} % used, ${free}).`,
    resolve: `🟢 Disk on ${host()} no longer fills up within ${DISK_FULL_RESOLVE_H} h (${pct} % used).`,
  });
}

// ── Certificates ─────────────────────────────────────────────────────────

export type CertResult = { ok: true; daysLeft: number } | { ok: false; error: string } | null;

/**
 * Opens TLS to the host on this server (GUST_SERVER_IP, else DNS) and checks the
 * certificate Traefik serves: trusted for that name and not close to expiry.
 * Traefik's own self-signed certificate means Let's Encrypt did not issue one.
 * null when the connection itself failed: that is a down alert, not a certificate one.
 */
export function checkCert(name: string, address = process.env.GUST_SERVER_IP || name): Promise<CertResult> {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: address, port: 443, servername: name, rejectUnauthorized: false, timeout: 8000 });
    const done = (r: CertResult) => {
      socket.destroy();
      resolve(r);
    };
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate() as PeerCertificate | undefined;
      const days = cert?.valid_to ? (Date.parse(cert.valid_to) - Date.now()) / 86_400_000 : Number.NaN;
      if (!socket.authorized) {
        const issuer = cert?.issuer?.CN ? ` (issued by ${cert.issuer.CN})` : '';
        done({ ok: false, error: `${String(socket.authorizationError ?? 'untrusted certificate')}${issuer}` });
      } else done({ ok: true, daysLeft: days });
    });
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}

export const CERT_MIN_DAYS = 14;

/** Hosts that should have a working certificate: Gust's own and every routed production domain. */
async function routedHosts(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ domains: services.domains, id: services.id })
    .from(services)
    .innerJoin(deployments, and(eq(deployments.serviceId, services.id), eq(deployments.state, 'live'), isNull(deployments.branch)))
    .where(eq(services.stopped, false));
  // Domains still on their way (DNS, first deploy) are checked by domains.ts, not alerted here.
  const pending = new Set(
    (await db.select({ host: serviceDomains.host, state: serviceDomains.state }).from(serviceDomains))
      .filter((d) => d.state !== 'live')
      .map((d) => d.host),
  );
  const hosts = new Set(rows.flatMap((r) => r.domains).filter((h) => !pending.has(h)));
  if (process.env.GUST_DOMAIN) hosts.add(process.env.GUST_DOMAIN);
  return [...hosts].sort();
}

export async function checkCertificates(log: Log, check = checkCert): Promise<void> {
  const hosts = await routedHosts();
  const present = new Set<string>();
  for (const h of hosts) {
    const key = `cert:${h}`;
    present.add(key);
    const r = await check(h);
    if (r === null) continue; // not reachable: no verdict on its certificate
    const bad = !r.ok || r.daysLeft < CERT_MIN_DAYS;
    const why = r.ok ? `it expires in ${Math.floor(r.daysLeft)} days and was not renewed` : r.error;
    if (bad) log(`certificate of ${h}: ${why}`);
    await alerter.update(key, {
      active: bad,
      // Two checks in a row (they run every 30 minutes), so an issue in progress is not an alert.
      forMs: 45 * 60_000,
      fire: `🟠 HTTPS certificate of ${h}: ${why}. Let's Encrypt did not issue or renew it. Check: gust logs traefik | grep -i acme`,
      resolve: `🟢 HTTPS certificate of ${h} is valid again.`,
    });
  }
  await alerter.resolveMissing('cert:', present, (key) => `🟢 ${key.slice(5)} is no longer routed; its certificate alert is closed.`);
}
