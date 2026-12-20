import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { FIXTURE_FILE } from './global-setup';

/** Shared helpers for the runner specs. */

export interface E2EFixtures {
  offline: { scheduleId: string; examId: string; bankId: string };
  timeout: { scheduleId: string; examId: string; bankId: string; durationSec: number; graceSec: number };
  /** Pass 4: results held until a staff member releases them. */
  pilot: { scheduleId: string; examId: string; bankId: string };
  /** Pass 4: a window that closes during the test, so the worker releases. */
  autorelease: { scheduleId: string; examId: string; bankId: string; closesAt: string };
  /** Pass 5: a T1 exam allowing two warnings before it suspends. */
  integrity: { scheduleId: string; examId: string; bankId: string; maxWarnings: number };
  /** Pass 5: a second T1 exam, for the single-active-session spec. */
  session: { scheduleId: string; examId: string; bankId: string };
  /** Pass 8: an exam with an essay, a photo answer and a file answer. */
  manualGrading: { scheduleId: string; examId: string; bankId: string };
  /** Pass 7: an exam carrying matching, ordering and an image-bearing question. */
  richTypes: {
    scheduleId: string;
    examId: string;
    bankId: string;
    assetId: string | null;
  };
  /** Pass 9: a proctored exam — identity check plus live snapshots. */
  proctored: {
    scheduleId: string;
    examId: string;
    bankId: string;
    snapshotIntervalSec: number;
  };
  /** Pass 9: a second proctored exam, for the decline path. */
  proctorDecline: { scheduleId: string; examId: string; bankId: string };
  /** Pass 10: a forward-only paper. */
  linear: { scheduleId: string; examId: string; bankId: string };
  /** Pass 10: three sections, locked on leaving. */
  sectional: { scheduleId: string; examId: string; bankId: string; sectionIds: string[] };
  /** Pass 10: a paper whose first section runs out of time during the spec. */
  sectionTime: {
    scheduleId: string;
    examId: string;
    bankId: string;
    sectionIds: string[];
    firstSectionDurationSec: number;
    graceSec: number;
  };
  /** Pass 11: an exam that can only be sat inside Safe Exam Browser. */
  sebLocked: {
    scheduleId: string;
    examId: string;
    bankId: string;
    examVersionId: string;
    configKey: string;
  };
  /** Pass 12: an exam with a coding question, released immediately. */
  coding: { scheduleId: string; examId: string; bankId: string };
  /** Where the worker's local email catcher writes result emails. */
  mailboxDir: string;
}

export const EXAMINER_EMAIL = `examiner@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`;

export function fixtures(): E2EFixtures {
  return JSON.parse(readFileSync(FIXTURE_FILE, 'utf8')) as E2EFixtures;
}

export const STUDENT_EMAIL = `student@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`;
export const PASSWORD = process.env.SEED_PASSWORD ?? 'DemoExam2026';

/** Signs the seeded candidate in through the real login form. */
export async function signInAsStudent(page: Page) {
  await page.goto('/login');
  await page.fill('#email', STUDENT_EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/student', { timeout: 30_000 });
}

export const GRADER_EMAIL = `grader@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`;

/**
 * Signs the seeded grader in (Pass 8).
 *
 * The `grader` role lands in the examiner console — `ROUTE_GROUP_ROLES` has put
 * it there since Pass 0 — but holds no other authority: it cannot read
 * `attempts`, which is what makes blind marking a property of the schema rather
 * than of the screen.
 */
export async function signInAsGrader(page: Page) {
  await page.goto('/login');
  await page.fill('#email', GRADER_EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/examiner', { timeout: 30_000 });
}

export const INVIGILATOR_EMAIL = `invigilator@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`;

/** Signs the seeded invigilator in through the real login form. */
export async function signInAsInvigilator(page: Page) {
  await page.goto('/login');
  await page.fill('#email', INVIGILATOR_EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/invigilator', { timeout: 30_000 });
}

/** Signs the seeded examiner in through the real login form. */
export async function signInAsExaminer(page: Page) {
  await page.goto('/login');
  await page.fill('#email', EXAMINER_EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/examiner', { timeout: 30_000 });
}

/**
 * Resolves the candidate's attempt for a schedule and navigates to the runner.
 *
 * Goes through POST /me/exams/:id/attempt, which is the lazy-build path — so
 * every spec also exercises "never fail a start because pre-create did not run".
 * It does NOT assume which screen appears: an attempt already in progress lands
 * straight in the exam, which is the behaviour a reload has to have.
 */
export async function openExam(page: Page, scheduleId: string) {
  const response = await page.request.post(`/api/v1/me/exams/${scheduleId}/attempt`, { data: {} });
  expect(response.ok()).toBeTruthy();

  const { attemptId } = (await response.json()) as { attemptId: string };
  await page.goto(`/exam/${attemptId}`);
  return attemptId;
}

/** Accepts the declaration and starts the timer, or resumes an exam in progress. */
export async function startExam(page: Page) {
  const ready = page.getByTestId('ready-screen');
  if (await ready.isVisible().catch(() => false)) {
    await page.getByTestId('declaration').check();
    await page.getByTestId('i-am-ready').click();
  }
  await expect(page.getByTestId('question')).toBeVisible();
  await expect(page.getByTestId('exam-timer')).toBeVisible();
}

/** Reads the save-status chip's machine-readable state. */
export async function saveStatus(page: Page): Promise<string> {
  return (await page.getByTestId('save-chip').getAttribute('data-save-status')) ?? '';
}

/** How many answers are still queued in IndexedDB. */
export async function pendingCount(page: Page): Promise<number> {
  const value = await page.getByTestId('save-chip').getAttribute('data-pending');
  return Number(value ?? 0);
}
