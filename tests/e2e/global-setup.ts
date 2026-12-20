import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { buildFixtureOverHttp } from './build-fixture';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

/**
 * E2E setup: start the worker, then build the exams the specs need.
 *
 * Two fixtures, because the two mandatory scenarios want different clocks:
 *   `offline` — a long exam, so the candidate has room to go offline and back
 *   `timeout` — a 45-second exam with a 5-second grace, so the deadline actually
 *               passes inside the test and the WORKER auto-submits it
 *   `pilot`   — Pass 4: a full exam whose results are held until a staff member
 *               releases them
 *   `autorelease` — Pass 4: a window that closes DURING the test, so the
 *               worker's close-time release runs for real
 *
 * The worker is started with the local email catcher pointed at a temporary
 * mailbox, so the pilot spec can read the actual rendered result email rather
 * than trusting that a stub returned true.
 */

export const FIXTURE_FILE = join(process.cwd(), 'tests', 'e2e', '.fixtures.json');
export const WORKER_PID_FILE = join(process.cwd(), 'tests', 'e2e', '.worker.pid');
/** Pass 11: the mock identity provider's process, so teardown can stop it. */
export const MOCK_IDP_PID_FILE = join(process.cwd(), 'tests', 'e2e', '.mock-idp.pid');
/** Pass 12: the code execution stand-in's process, likewise. */
export const MOCK_JUDGE0_PID_FILE = join(process.cwd(), 'tests', 'e2e', '.mock-judge0.pid');
/** Where the local catcher writes the result emails the pilot spec reads. */
export const MAILBOX_DIR = join(process.cwd(), 'tests', 'e2e', '.mailbox');

export default async function globalSetup() {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      'E2E needs local Supabase. Run `npm run db:start && npm run db:seed`, then copy the keys into .env.local.',
    );
  }

  mkdirSync(dirname(FIXTURE_FILE), { recursive: true });
  // A clean mailbox, so a previous run's emails cannot satisfy this one's
  // assertions.
  rmSync(MAILBOX_DIR, { recursive: true, force: true });
  mkdirSync(MAILBOX_DIR, { recursive: true });

  /**
   * Pass 11: the mock identity provider.
   *
   * Started BEFORE the fixtures and on a fixed port, because
   * `playwright.config.ts` has already written its issuer into the application's
   * environment — the provider registry is read from the environment at request
   * time, exactly as a real university's will be.
   */
  const mockIdp = spawn(
    process.execPath,
    ['--import', 'tsx', join(process.cwd(), 'tests', 'e2e', 'mock-idp.ts')],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MOCK_IDP_PORT: String(process.env.MOCK_IDP_PORT ?? 3199),
        MOCK_IDP_CONTROL_PORT: String(process.env.MOCK_IDP_CONTROL_PORT ?? 3198),
        MOCK_IDP_CLIENT_ID: 'exam-portal-e2e',
        MOCK_IDP_CLIENT_SECRET: 'e2e-secret',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    },
  );

  mockIdp.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.log(`[mock-idp] ${text}`);
  });
  mockIdp.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.error(`[mock-idp] ${text}`);
  });

  if (mockIdp.pid) writeFileSync(MOCK_IDP_PID_FILE, String(mockIdp.pid), 'utf8');

  // Wait for it to answer, rather than sleeping and hoping.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const health = await fetch(
        `http://127.0.0.1:${process.env.MOCK_IDP_CONTROL_PORT ?? 3198}/_control/health`,
      );
      if (health.ok) break;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  /**
   * Pass 12: the code execution service.
   *
   * Started before the fixtures and on a fixed port, because
   * `playwright.config.ts` has already written `JUDGE0_URL` into the
   * application's environment — which is how a deployment names the isolated
   * service it does not itself start, and why the application has no code path
   * that would launch one.
   *
   * This stand-in executes nothing. See its header, and §4 of
   * `docs/PASS-12-VERIFICATION.md`, for why the real container is a manual
   * deployment-step check.
   */
  const mockJudge0 = spawn(
    process.execPath,
    ['--import', 'tsx', join(process.cwd(), 'tests', 'e2e', 'mock-judge0.ts')],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MOCK_JUDGE0_PORT: String(process.env.MOCK_JUDGE0_PORT ?? 3197),
        MOCK_JUDGE0_CONTROL_PORT: String(process.env.MOCK_JUDGE0_CONTROL_PORT ?? 3196),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    },
  );

  mockJudge0.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.log(`[mock-judge0] ${text}`);
  });
  mockJudge0.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.error(`[mock-judge0] ${text}`);
  });

  if (mockJudge0.pid) writeFileSync(MOCK_JUDGE0_PID_FILE, String(mockJudge0.pid), 'utf8');

  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const health = await fetch(
        `http://127.0.0.1:${process.env.MOCK_JUDGE0_CONTROL_PORT ?? 3196}/_control/health`,
      );
      if (health.ok) break;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  // --- the worker ----------------------------------------------------------
  // Spawned here rather than as a Playwright webServer: it exposes no port to
  // poll, but the timeout scenario is meaningless without it.
  // Spawned as `node --import tsx worker/index.ts` rather than through npm:
  // spawning a .cmd shim fails with EINVAL on current Node/Windows, and going
  // straight to the interpreter avoids a shell on every platform.
  const worker = spawn(
    process.execPath,
    [
      // `server-only` resolves to a no-op under the react-server condition.
      // The worker shares lib/services with the app but is a plain Node
      // process, so it must opt in explicitly.
      '--conditions=react-server',
      '--import',
      'tsx',
      join(process.cwd(), 'worker', 'index.ts'),
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Sweep briskly so the timeout test does not wait a quarter of a minute
        // for the safety net. The delayed job should win anyway.
        SWEEPER_INTERVAL_MS: '3000',
        // Pass 4: send result emails to a local directory the specs can read.
        EMAIL_PROVIDER: 'catcher',
        MAILBOX_DIR,
        EMAIL_FROM: 'Exam Portal <exams@e2e.test>',
        APP_BASE_URL: `http://127.0.0.1:${process.env.E2E_PORT ?? 3100}`,
        INSTITUTION_NAME: 'E2E Institute',
        /**
         * Pass 12. The WORKER is the process that grades, so it is the process
         * that talks to the execution service. Without this a coding paper
         * submits, the grading job refuses to mark (correctly), and the spec
         * would be waiting for a result that is deliberately never written.
         */
        JUDGE0_URL: `http://127.0.0.1:${process.env.MOCK_JUDGE0_PORT ?? 3197}`,
        JUDGE0_POLL_INTERVAL_MS: '100',
        JUDGE0_POLL_TIMEOUT_MS: '20000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    },
  );

  worker.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.log(`[worker] ${text}`);
  });
  worker.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) console.error(`[worker] ${text}`);
  });

  if (worker.pid) writeFileSync(WORKER_PID_FILE, String(worker.pid), 'utf8');

  // Give the worker a moment to connect to Redis before the specs rely on it.
  await new Promise((resolve) => setTimeout(resolve, 3000));

  // --- fixtures -------------------------------------------------------------
  console.log('[e2e] building fixtures…');

  const port = Number(process.env.E2E_PORT ?? 3100);
  const shared = {
    baseUrl: `http://127.0.0.1:${port}`,
    domain: process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test',
    password: process.env.SEED_PASSWORD ?? 'DemoExam2026',
    studentEmail: `student@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`,
  };

  const offline = await buildFixtureOverHttp({
    ...shared,
    label: 'offline',
    durationSec: 3600,
    graceSec: 60,
    questionCount: 4,
  });

  const timeout = await buildFixtureOverHttp({
    ...shared,
    label: 'timeout',
    durationSec: 45,
    graceSec: 5,
    questionCount: 3,
  });

  // Pass 4. Held until a staff member releases — the spec's default policy.
  const pilot = await buildFixtureOverHttp({
    ...shared,
    label: 'pilot',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 4,
  });

  /**
   * Pass 4, the automatic path. The window closes a hundred seconds from now:
   * long enough for the candidate to sit and submit (about fifteen), short
   * enough that the whole spec finishes inside Playwright's 150-second per-test
   * budget on a slow CI runner. The worker's close-time release is what
   * publishes this one — nobody clicks anything.
   */
  /**
   * Pass 5. A T1 exam with a two-warning allowance, so the third counted event
   * is the one that suspends — short enough to reach inside a test, long enough
   * that "the LAST warning is still a warning" is actually exercised.
   *
   * A second, separate fixture for the session test: taking over a sitting is
   * destructive to it, and sharing one attempt between the two specs would make
   * each depend on the other's order.
   */
  const integrity = await buildFixtureOverHttp({
    ...shared,
    label: 'integrity',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 4,
    integrityTier: 'T1',
    maxWarnings: 2,
    fullscreenRequired: false,
  });

  const session = await buildFixtureOverHttp({
    ...shared,
    label: 'session',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 3,
    integrityTier: 'T1',
    maxWarnings: 5,
    fullscreenRequired: false,
  });

  /**
   * Pass 7. The same bank as a normal exam PLUS an authored matching question
   * carrying a real uploaded figure, and an authored ordering question — so the
   * runner spec has all three kinds of answer control and an image to render.
   */
  const richTypes = await buildFixtureOverHttp({
    ...shared,
    label: 'rich-types',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 1,
    withPass7Questions: true,
  });

  /**
   * Pass 8. One MCQ plus the three manually marked types, with `immediate`
   * release so the spec can watch a result appear the moment the last mark
   * lands — the whole point of the pass, in one fixture.
   */
  const manualGrading = await buildFixtureOverHttp({
    ...shared,
    label: 'manual-grading',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 1,
    withPass8Questions: true,
    releasePolicy: 'immediate',
  });

  /**
   * Pass 9. A fully proctored exam: identity check AND live snapshots, with the
   * shortest interval the engine allows so a still is actually taken during a
   * test rather than asserted about in theory.
   *
   * A SECOND fixture for the decline path, because declining is terminal for
   * that attempt — sharing one sitting between "consent and sit it" and "decline
   * and be routed away" would make each spec depend on the other's order, which
   * is the mistake the Pass 5 integrity/session pair already avoided.
   */
  const proctored = await buildFixtureOverHttp({
    ...shared,
    label: 'proctored',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 2,
    proctoring: {
      identity_check: true,
      live_snapshots: true,
      snapshot_interval_sec: 60,
      retention_days: 1,
      decline_alternative: 'Report to the invigilator in lab B2 to sit this exam there instead.',
    },
  });

  const proctorDecline = await buildFixtureOverHttp({
    ...shared,
    label: 'proctor-decline',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 2,
    proctoring: {
      identity_check: true,
      live_snapshots: true,
      snapshot_interval_sec: 60,
      decline_alternative: 'Report to the invigilator in lab B2 to sit this exam there instead.',
    },
  });

  /**
   * Pass 10. Three papers, one per navigation mode that has something to prove.
   *
   *   `linear`     four questions, forward-only
   *   `sectional`  three sections of two, locked on leaving
   *   `sectionTime` two sections, the FIRST of which runs out during the spec —
   *                 25 seconds, so the worker locks it on time while the
   *                 candidate sits there doing nothing
   */
  const linear = await buildFixtureOverHttp({
    ...shared,
    label: 'linear',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 4,
    navigation: { mode: 'linear' },
  });

  const sectional = await buildFixtureOverHttp({
    ...shared,
    label: 'sectional',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 6,
    navigation: { mode: 'sectional' },
    sections: [
      { title: 'Part A', durationSec: null, questionCount: 2 },
      { title: 'Part B', durationSec: null, questionCount: 2 },
      { title: 'Part C', durationSec: null, questionCount: 2 },
    ],
  });

  const sectionTime = await buildFixtureOverHttp({
    ...shared,
    label: 'section-time',
    durationSec: 25,
    graceSec: 5,
    questionCount: 4,
    timingMode: 'per_section',
    navigation: { mode: 'sectional' },
    sections: [
      // Short enough to expire inside the spec, long enough to answer one question.
      { title: 'Part A', durationSec: 25, questionCount: 2 },
      { title: 'Part B', durationSec: 900, questionCount: 2 },
    ],
  });

  /**
   * Pass 11. A locked-down exam, with a Config Key the spec knows.
   *
   * The key is a fixture constant so the spec can compute the hash a real Safe
   * Exam Browser client would send — which is the only way to assert that a
   * VALID hash is accepted without a real SEB client in the loop. The refusal
   * side needs no key at all.
   */
  const SEB_CONFIG_KEY = 'ab12'.repeat(16);
  const sebLocked = await buildFixtureOverHttp({
    ...shared,
    label: 'seb-locked',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 3,
    seb: { require_seb: true, download_note: 'Open Exam.seb from the desktop.' },
    sebKeys: { configKey: SEB_CONFIG_KEY },
  });

  /**
   * Pass 12. One MCQ plus a coding question, released immediately, so the spec
   * can watch a mark that came from an EXECUTION appear on the receipt.
   */
  const coding = await buildFixtureOverHttp({
    ...shared,
    label: 'coding',
    durationSec: 1800,
    graceSec: 30,
    questionCount: 1,
    withPass12Questions: true,
    releasePolicy: 'immediate',
  });

  const autoreleaseClosesInMs = 100_000;
  const autorelease = await buildFixtureOverHttp({
    ...shared,
    label: 'autorelease',
    durationSec: 90,
    graceSec: 5,
    questionCount: 3,
    closesInMs: autoreleaseClosesInMs,
  });

  writeFileSync(
    FIXTURE_FILE,
    JSON.stringify(
      {
        offline: {
          scheduleId: offline.scheduleId,
          examId: offline.examId,
          bankId: offline.bankId,
        },
        timeout: {
          scheduleId: timeout.scheduleId,
          examId: timeout.examId,
          bankId: timeout.bankId,
          durationSec: 45,
          graceSec: 5,
        },
        pilot: {
          scheduleId: pilot.scheduleId,
          examId: pilot.examId,
          bankId: pilot.bankId,
        },
        autorelease: {
          scheduleId: autorelease.scheduleId,
          examId: autorelease.examId,
          bankId: autorelease.bankId,
          closesAt: autorelease.closesAt,
        },
        integrity: {
          scheduleId: integrity.scheduleId,
          examId: integrity.examId,
          bankId: integrity.bankId,
          maxWarnings: 2,
        },
        session: {
          scheduleId: session.scheduleId,
          examId: session.examId,
          bankId: session.bankId,
        },
        richTypes: {
          scheduleId: richTypes.scheduleId,
          examId: richTypes.examId,
          bankId: richTypes.bankId,
          assetId: richTypes.assetId,
        },
        manualGrading: {
          scheduleId: manualGrading.scheduleId,
          examId: manualGrading.examId,
          bankId: manualGrading.bankId,
        },
        proctored: {
          scheduleId: proctored.scheduleId,
          examId: proctored.examId,
          bankId: proctored.bankId,
          snapshotIntervalSec: 60,
        },
        proctorDecline: {
          scheduleId: proctorDecline.scheduleId,
          examId: proctorDecline.examId,
          bankId: proctorDecline.bankId,
        },
        linear: {
          scheduleId: linear.scheduleId,
          examId: linear.examId,
          bankId: linear.bankId,
        },
        sectional: {
          scheduleId: sectional.scheduleId,
          examId: sectional.examId,
          bankId: sectional.bankId,
          sectionIds: sectional.sectionIds,
        },
        sectionTime: {
          scheduleId: sectionTime.scheduleId,
          examId: sectionTime.examId,
          bankId: sectionTime.bankId,
          sectionIds: sectionTime.sectionIds,
          firstSectionDurationSec: 25,
          graceSec: 5,
        },
        coding: {
          scheduleId: coding.scheduleId,
          examId: coding.examId,
          bankId: coding.bankId,
        },
        sebLocked: {
          scheduleId: sebLocked.scheduleId,
          examId: sebLocked.examId,
          bankId: sebLocked.bankId,
          examVersionId: sebLocked.examVersionId,
          configKey: SEB_CONFIG_KEY,
        },
        mailboxDir: MAILBOX_DIR,
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log('[e2e] fixtures ready');
}
