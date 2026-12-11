import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

import { testEnv } from '../../vitest.env.mts';

const here = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(async () => ({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    passWithNoTests: true,
    env: await testEnv(here),
    // DB-backed test files share one database; run files one after another.
    fileParallelism: false,
  },
}));
