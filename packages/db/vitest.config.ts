import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

import { testEnv } from '../../vitest.env.mts';

export default defineConfig(async () => ({
  test: {
    environment: 'node',
    passWithNoTests: true,
    env: await testEnv(fileURLToPath(new URL('.', import.meta.url))),
    // DB-backed test files share one database; run files one after another.
    fileParallelism: false,
  },
}));
