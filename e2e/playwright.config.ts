// End-to-end tests against the local dev stack (pnpm infra:up, pnpm dev).
// Sign-in uses the break-glass account from apps/web/.env.local
// (BREAK_GLASS_EMAIL / BREAK_GLASS_PASSWORD, created by
// `pnpm --filter @gust/web auth:break-glass`). GUST_E2E_URL picks another host.
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig, devices } from '@playwright/test';

const local = new URL('../apps/web/.env.local', import.meta.url);
if (existsSync(local)) {
  for (const [k, v] of Object.entries(parseEnv(readFileSync(local, 'utf8')))) process.env[k] ??= v;
}

export default defineConfig({
  testDir: './specs',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.GUST_E2E_URL ?? 'http://localhost:3100',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
