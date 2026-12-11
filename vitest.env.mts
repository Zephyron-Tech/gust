// Test environment shared by every package's vitest.config.ts, so `pnpm test`
// works without exporting anything by hand.
//
// Order, last one wins: safe test defaults, then the package's .env, .env.local,
// .env.test and .env.test.local, then the shell (CI sets its own values).
//
// DB-backed tests run only when the database answers: GUST_TEST_DB is '1' then,
// '0' otherwise, and those tests skip themselves. In CI (or with
// GUST_TEST_DB_REQUIRED=1) an unreachable database fails the run instead, so
// they are never skipped there by accident.
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const DEFAULTS: Record<string, string> = {
  DATABASE_URL: 'postgres://gust:gust@127.0.0.1:5434/gust',
  // Test-only values, never used outside tests.
  GUST_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  BETTER_AUTH_SECRET: 'gust-test-only-secret-0123456789abcdef',
  BETTER_AUTH_URL: 'http://localhost:3100',
  ENGINE_TOKEN: 'gust-test-engine-token',
};

const FILES = ['.env', '.env.local', '.env.test', '.env.test.local'];

function readFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of FILES) {
    const path = join(dir, f);
    if (existsSync(path)) Object.assign(out, parseEnv(readFileSync(path, 'utf8')));
  }
  // An empty value in a file (KEY= copied from .env.example) does not override a default.
  for (const [k, v] of Object.entries(out)) if (v === '') delete out[k];
  return out;
}

function reachable(url: string, timeoutMs = 1500): Promise<boolean> {
  let host: string;
  let port: number;
  try {
    const u = new URL(url);
    host = u.hostname;
    port = Number(u.port || 5432);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const s = createConnection({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** The env for a package's tests; `dir` is the package folder. */
export async function testEnv(dir: string): Promise<Record<string, string>> {
  const shell = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const env = { ...DEFAULTS, ...readFiles(dir), ...shell };
  const required = env.GUST_TEST_DB_REQUIRED === '1' || env.CI === 'true';
  const up = await reachable(env.DATABASE_URL);
  if (!up && required) throw new Error(`The test database at ${new URL(env.DATABASE_URL).host} does not answer (GUST_TEST_DB_REQUIRED).`);
  env.GUST_TEST_DB = up ? '1' : '0';
  // Code that reads process.env while the config loads (or in globalSetup) sees the same values.
  for (const [k, v] of Object.entries(env)) process.env[k] ??= v;
  process.env.GUST_TEST_DB = env.GUST_TEST_DB;
  return env;
}
