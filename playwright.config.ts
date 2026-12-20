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

/** Pass 11: the mock identity provider's fixed address. See webServer.env. */
const MOCK_IDP_PORT = Number(process.env.MOCK_IDP_PORT ?? 3199);
const MOCK_IDP_URL = `http://127.0.0.1:${MOCK_IDP_PORT}`;

/**
 * Pass 12: the code execution service's fixed address.
 *
 * Fixed for the same reason the issuer is: `JUDGE0_URL` goes into the
 * application's environment before anything is running, which is how a
 * deployment names the isolated service it does not itself start.
 */
const MOCK_JUDGE0_PORT = Number(process.env.MOCK_JUDGE0_PORT ?? 3197);
const MOCK_JUDGE0_URL = `http://127.0.0.1:${MOCK_JUDGE0_PORT}`;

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
    env: {
      APP_BASE_URL: BASE_URL,
      /**
       * Pass 11. The mock identity provider, named before it is running.
       *
       * The application reads its provider registry from the environment at
       * request time, so the issuer can be written here and the server started by
       * globalSetup — which is also how a real deployment works: the university's
       * identity provider is configuration, not a dependency this process starts.
       *
       * The port is FIXED because the environment has to name it in advance.
       */
      SSO_PROVIDERS: 'mock',
      SSO_MOCK_ISSUER: MOCK_IDP_URL,
      SSO_MOCK_CLIENT_ID: 'exam-portal-e2e',
      SSO_MOCK_CLIENT_SECRET: 'e2e-secret',
      SSO_MOCK_AUTHORIZATION_ENDPOINT: `${MOCK_IDP_URL}/authorize`,
      SSO_MOCK_TOKEN_ENDPOINT: `${MOCK_IDP_URL}/token`,
      SSO_MOCK_JWKS_URI: `${MOCK_IDP_URL}/jwks`,
      SSO_MOCK_LABEL: 'Mock University',
      SSO_MOCK_GROUPS_CLAIM: 'groups',
      /**
       * The organisation these logins belong to, by SLUG.
       *
       * The seeded demo org's UUID is generated at install time, so the config
       * cannot name it — but the slug is deterministic, which is why a provider
       * may be configured either way.
       */
      SSO_MOCK_ORG_SLUG: process.env.SEED_ORG_SLUG ?? 'demo-institute',
      /** Claim-based elevation is OFF unless a deployment switches it on. */
      SSO_CLAIM_ELEVATION: 'true',
      /**
       * Pass 12. The execution service, named in the environment and reached
       * only from the server — nothing in the browser bundle ever learns this
       * address, which `tests/unit/judge0-containment.test.ts` keeps true.
       */
      JUDGE0_URL: MOCK_JUDGE0_URL,
      JUDGE0_POLL_INTERVAL_MS: '100',
      JUDGE0_POLL_TIMEOUT_MS: '20000',
    },
    url: `${BASE_URL}/login`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
