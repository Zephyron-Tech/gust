// Monitoring of Gust and its host, started once from main.ts:
//   every minute     engine, Postgres, Traefik and the disk, with Discord alerts
//   every 5 minutes  the healthchecks.io heartbeat (dead-man switch)
//   every 30 minutes the HTTPS certificates of routed hosts
//   every minute     the stacks on the host that Gust did not deploy (adopt.ts)
// Crash loops and services that stay down are alerted from reconcile.ts, which
// already looks at every container. See docs/monitoring.md.
import { syncAdopted } from '../adopt';
import { alerterReady } from './alerter';
import { alertOnProbe, checkCertificates, checkDisk, type Probe, probe } from './checks';
import { sendHeartbeat } from './heartbeat';

type Log = (line: string) => void;

const seconds = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 1000;
};

let last: Probe | null = null;

async function healthTick(log: Log) {
  const p = await probe();
  last = p;
  if (p.failures.length) log(`health: ${p.failures.join('; ')}`);
  await alerterReady();
  await alertOnProbe(p);
  await checkDisk(log);
}

async function heartbeatTick(log: Log) {
  // A probe older than two minutes says nothing about now.
  const p = last && Date.now() - last.at < 2 * 60_000 ? last : await probe();
  await sendHeartbeat(p, log);
}

export function startMonitoring(log: Log): void {
  const guard = (name: string, fn: () => Promise<void>) => () => {
    fn().catch((e) => log(`${name} failed: ${(e as Error).message}`));
  };
  const health = guard('health check', () => healthTick(log));
  const heartbeat = guard('heartbeat', () => heartbeatTick(log));
  const certs = guard('certificate check', async () => {
    await alerterReady();
    await checkCertificates(log);
  });
  const adopted = guard('adopted stacks', () => syncAdopted(log));
  setTimeout(adopted, 20_000);
  setInterval(adopted, seconds('ADOPT_SYNC_EVERY_S', 60));
  setTimeout(health, 10_000);
  setInterval(health, seconds('HEALTH_CHECK_EVERY_S', 60));
  // The first ping after the first probe, so a fresh start reports at once.
  setTimeout(heartbeat, 15_000);
  setInterval(heartbeat, seconds('HEALTHCHECK_EVERY_S', 300));
  setTimeout(certs, 60_000);
  setInterval(certs, seconds('CERT_CHECK_EVERY_S', 1800));
}
