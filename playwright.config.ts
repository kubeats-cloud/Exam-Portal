import { defineConfig, devices } from '@playwright/test';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

/**
 * End-to-end tests for the exam runner (docs/BUILD-SPEC.md §13).
 *
 * Two of these are mandatory and this pass does not pass without them:
 *   * an OFFLINE DROP mid-exam — answers queue in IndexedDB and sync on return
 *   * a TIMEOUT — the clock runs out and the server auto-submits
 *
 * The timeout test needs the WORKER running, because that is what processes the
 * delayed auto-submit job and runs the sweeper. globalSetup starts it, so the
 * tests exercise the real two-process architecture rather than a stub.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './tests/e2e',
  // The exam flows are stateful and share one seeded candidate.
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 150_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],

  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',

  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // A lab machine, not a phone.
    viewport: { width: 1440, height: 900 },
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        /**
         * Pass 8: a FAKE camera, so §15.2's in-browser capture is genuinely
         * exercised rather than skipped.
         *
         * Chromium's `--use-fake-device-for-media-stream` serves a synthetic
         * rolling pattern to `getUserMedia`, and `--use-fake-ui-for-media-stream`
         * auto-grants the permission prompt a headless run cannot click. The
         * stream is real as far as the page is concerned: the runner draws it to
         * a canvas and uploads a real JPEG, which the server then sniffs,
         * stores and scans like any other.
         */
        launchOptions: {
          args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        },
        permissions: ['camera'],
      },
    },
  ],

  webServer: {
    // A production build: the runner's real bundle, not the dev server's.
    command: `npm run start:standalone -- --port ${PORT}`,
    /**
     * Pass 8: the app must know its own public name.
     *
     * A standalone Node server binds `0.0.0.0`, so a URL derived from the
     * request would be unreachable — which is exactly what a deployment sets
     * `APP_BASE_URL` for, and what the QR hand-off needs.
     */
    env: { APP_BASE_URL: BASE_URL },
    url: `${BASE_URL}/login`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
