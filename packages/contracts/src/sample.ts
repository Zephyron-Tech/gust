// Seed data for `pnpm db:seed`: Zephyron's projects and services for a fresh
// development database. Nothing in the running product reads this file.
import type { EnvVar, Project } from './index';

const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN).toISOString();

export const projects: Project[] = [
  {
    slug: 'demo',
    repo: 'Zephyron-Tech/gust (infra/demo-app)',
    domain: 'hello.localhost',
    health: 'live',
    lastDeploy: ago(5),
    services: [
      {
        name: 'hello',
        type: 'app',
        image: 'demo/hello',
        port: 3000,
        healthPath: '/healthz',
        domains: ['hello.localhost'],
        cpu: 0.5,
        memoryMb: 128,
        health: 'live',
      },
    ],
  },
  {
    slug: 'zephyron-web',
    repo: 'Zephyron-Tech/zephyron-website',
    domain: 'zephyron.tech',
    health: 'live',
    lastDeploy: ago(12),
    services: [{ name: 'web', type: 'app', image: 'zephyron-web/web', port: 3000, healthPath: '/', cpu: 1, memoryMb: 512, health: 'live' }],
  },
  {
    slug: 'smart-targets',
    repo: 'Zephyron-Tech/smart-targets-core',
    domain: 'api.targets.zephyron.tech',
    health: 'live',
    lastDeploy: ago(120),
    services: [
      { name: 'api', type: 'app', image: 'smart-targets/api', port: 3000, healthPath: '/healthz', cpu: 1, memoryMb: 512, health: 'live' },
      { name: 'admin', type: 'app', image: 'smart-targets/admin', port: 3000, healthPath: '/', cpu: 0.5, memoryMb: 256, health: 'live' },
      { name: 'db', type: 'stateful', image: 'postgres:15', cpu: 1, memoryMb: 1024, health: 'live' },
    ],
  },
  {
    slug: 'gridtime',
    repo: 'Zephyron-Tech/GridTime',
    domain: 'gridtime.eu',
    health: 'live',
    lastDeploy: ago(60 * 26),
    services: [
      { name: 'frontend', type: 'app', image: 'gridtime/frontend', port: 3000, healthPath: '/', cpu: 0.5, memoryMb: 384, health: 'live' },
      {
        name: 'backend',
        type: 'app',
        image: 'gridtime/backend',
        port: 8000,
        healthPath: '/health',
        cpu: 0.5,
        memoryMb: 384,
        health: 'live',
      },
      { name: 'db', type: 'stateful', image: 'postgres:16', cpu: 1, memoryMb: 1024, health: 'live' },
    ],
  },
  {
    slug: 'moodtracker',
    repo: 'Zephyron-Tech/MoodTracker',
    domain: 'api.moodtracker.zephyron.tech',
    health: 'failed',
    lastDeploy: ago(60 * 72),
    services: [
      { name: 'api', type: 'app', image: 'moodtracker/api', port: 8080, healthPath: '/health', cpu: 0.5, memoryMb: 256, health: 'failed' },
      { name: 'db', type: 'stateful', image: 'postgres:16', cpu: 1, memoryMb: 1024, health: 'live' },
    ],
  },
  {
    slug: 'converter',
    repo: 'vandlj/universal-file-converter',
    domain: 'converter.zephyron.tech',
    health: 'live',
    lastDeploy: ago(60 * 24 * 5),
    services: [
      { name: 'frontend', type: 'app', image: 'converter/frontend', port: 3000, healthPath: '/', cpu: 0.5, memoryMb: 256, health: 'live' },
      {
        name: 'backend',
        type: 'app',
        image: 'converter/backend',
        port: 8000,
        healthPath: '/health',
        cpu: 1,
        memoryMb: 1024,
        health: 'live',
      },
      { name: 'redis', type: 'stateful', image: 'redis:7-alpine', cpu: 0.25, memoryMb: 128, health: 'live' },
    ],
  },
  {
    slug: 'clearway',
    repo: 'clearway-dev/clearway-data-backend',
    domain: 'api-mobile.zephyron.tech',
    health: 'stopped',
    lastDeploy: ago(60 * 24 * 40),
    services: [
      { name: 'api', type: 'app', image: 'clearway/api', port: 8000, healthPath: '/health', cpu: 1, memoryMb: 512, health: 'stopped' },
      { name: 'worker', type: 'app', image: 'clearway/api', cpu: 1, memoryMb: 512, health: 'stopped' },
      { name: 'db', type: 'stateful', image: 'postgis/postgis:16-3.4', cpu: 1, memoryMb: 2048, health: 'stopped' },
    ],
  },
];

export const env: EnvVar[] = [
  { key: 'DATABASE_URL', value: 'postgres://app:k2Lq9x@gust-smart-targets-db:5432/app', secret: true, scope: 'production' },
  { key: 'JWT_SECRET', value: 'replace-me', secret: true, scope: 'production' },
  { key: 'SENTRY_DSN', value: 'https://4f1c@o88.ingest.sentry.io/88', secret: true, scope: 'production' },
  { key: 'NODE_ENV', value: 'production', secret: false, scope: 'production' },
  { key: 'PUBLIC_URL', value: 'https://api.targets.zephyron.tech', secret: false, scope: 'production' },
  { key: 'PUBLIC_URL', value: 'https://pr-42.smart-targets.preview.zephyron.tech', secret: false, scope: 'preview' },
];
