import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['lib/**/__tests__/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['node_modules/**', '.next/**', 'tests/e2e/**', 'tests/load/**'],
    setupFiles: ['tests/setup.ts'],
    /**
     * One file at a time.
     *
     * The integration suites all act on the SAME seeded demo org and build
     * substantial fixtures (import a bank, publish an exam, schedule it). Run in
     * parallel they contend on the same rows and the same handful of auth
     * sessions, which shows up as hook timeouts and empty lookups rather than as
     * honest assertion failures. The whole suite runs in a few seconds either
     * way, so determinism is the better trade.
     */
    fileParallelism: false,
    /** The delivery fixtures do real work: import, publish, schedule, assign. */
    hookTimeout: 120_000,
    testTimeout: 60_000,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
      // The 'server-only' guard throws outside an RSC bundle; neutralise it for tests.
      'server-only': fileURLToPath(new URL('./tests/stubs/server-only.ts', import.meta.url)),
    },
  },
});
