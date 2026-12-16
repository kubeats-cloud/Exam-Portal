import { fail, issue, ok, type Result } from '../result';
import { MS } from '../attempt/timing';
import type { AttemptStatus } from '../types';

/**
 * The invigilator's five actions, as rules rather than as SQL
 * (docs/BUILD-SPEC.md §12: `POST /attempts/:id/{pause|resume|extend|reopen|unlock}`).
 *
 * Pure. Each function answers "is this action legal from here, and what are the
 * resulting numbers" — the service then asks Postgres to apply them inside one
 * transaction with the audit row.
 */

export type InvigilatorActionKind = 'pause' | 'resume' | 'extend' | 'reopen' | 'unlock';

export const INVIGILATOR_ACTIONS: readonly InvigilatorActionKind[] = [
  'pause',
  'resume',
  'extend',
  'reopen',
  'unlock',
];

/** The most an invigilator may add in one go. Bigger needs a second, audited action. */
export const MAX_EXTENSION_SEC = 4 * 3600;
/** The allowance a reopened attempt may be given, bounded like any other. */
export const MAX_REOPEN_ALLOWANCE_SEC = 24 * 3600;
export const DEFAULT_REOPEN_ALLOWANCE_SEC = 15 * 60;

export interface AttemptControlState {
  status: AttemptStatus;
  paused: boolean;
  deadlineAtMs: number | null;
  /** Whether this attempt's result has already been published to the candidate. */
  resultReleased: boolean;
}

/**
 * PAUSE — stop the clock.
 *
 * Legal only on a live, unpaused attempt. A paused attempt accepts no response
 * writes (RLS sees to that) and its remaining time is frozen; resume gives the
 * paused seconds back, because a fire alarm is not an exam question.
 */
export function canPause(state: AttemptControlState): Result<{ ok: true }> {
  if (state.status !== 'IN_PROGRESS') {
    return fail(
      issue(
        'status',
        'not_allowed',
        `only an exam in progress can be paused (this one is ${state.status})`,
      ),
    );
  }
  if (state.paused) {
    return fail(issue('status', 'not_allowed', 'this exam is already paused'));
  }
  return ok({ ok: true });
}

export function canResume(state: AttemptControlState): Result<{ ok: true }> {
  if (state.status !== 'IN_PROGRESS') {
    return fail(
      issue(
        'status',
        'not_allowed',
        `only an exam in progress can be resumed (this one is ${state.status})`,
      ),
    );
  }
  if (!state.paused) {
    return fail(issue('status', 'not_allowed', 'this exam is not paused'));
  }
  return ok({ ok: true });
}

/**
 * EXTEND — move the deadline out.
 *
 * Returns the number of seconds, validated. The new deadline itself is derived
 * in Postgres from the stored `deadline_at`, not here: computing it in Node and
 * sending an instant would reintroduce exactly the round-trip drift Pass 3's
 * allowance rule exists to avoid.
 */
export function validateExtension(extraSec: number): Result<number> {
  if (!Number.isInteger(extraSec) || extraSec === 0) {
    return fail(
      issue('extraSec', 'invalid_type', 'an extension must be a whole number of seconds'),
    );
  }
  if (extraSec < 0) {
    return fail(
      issue(
        'extraSec',
        'not_allowed',
        'an extension adds time; shortening an exam in progress is not an invigilator action',
      ),
    );
  }
  if (extraSec > MAX_EXTENSION_SEC) {
    return fail(
      issue(
        'extraSec',
        'out_of_range',
        `an extension may not exceed ${MAX_EXTENSION_SEC / 3600} hours at once`,
      ),
    );
  }
  return ok(extraSec);
}

export function canExtend(state: AttemptControlState): Result<{ ok: true }> {
  if (state.status !== 'IN_PROGRESS') {
    return fail(
      issue(
        'status',
        'not_allowed',
        `only an exam in progress can be extended (this one is ${state.status}) — reopen it instead`,
      ),
    );
  }
  if (state.deadlineAtMs === null) {
    return fail(issue('deadlineAt', 'required', 'this attempt has no deadline to extend'));
  }
  return ok({ ok: true });
}

/**
 * REOPEN — put a finalised or suspended attempt back in progress.
 *
 * The one action that undoes something, and so the one with a hard limit: a
 * RELEASED result cannot be reopened. Pass 4 made release one-way on purpose —
 * telling a cohort their marks and then reopening one candidate's paper is not a
 * state this system models. A result that is graded but still held is fine:
 * grading recomputes rather than accumulates, so the re-submit simply overwrites
 * it.
 */
export function canReopen(state: AttemptControlState): Result<{ ok: true }> {
  if (state.status === 'PRECREATED') {
    return fail(
      issue(
        'status',
        'not_allowed',
        'this exam has not been started, so there is nothing to reopen',
      ),
    );
  }
  if (state.status === 'IN_PROGRESS') {
    return fail(issue('status', 'not_allowed', 'this exam is already in progress'));
  }
  if (state.resultReleased) {
    return fail(
      issue(
        'status',
        'not_allowed',
        'this result has already been released to the candidate; a released mark cannot be reopened',
      ),
    );
  }
  return ok({ ok: true });
}

export function validateReopenAllowance(allowanceSec: number): Result<number> {
  if (!Number.isInteger(allowanceSec) || allowanceSec <= 0) {
    return fail(
      issue(
        'allowanceSec',
        'out_of_range',
        'a reopened exam needs a positive whole number of seconds',
      ),
    );
  }
  if (allowanceSec > MAX_REOPEN_ALLOWANCE_SEC) {
    return fail(
      issue(
        'allowanceSec',
        'out_of_range',
        `a reopened exam may not run longer than ${MAX_REOPEN_ALLOWANCE_SEC} seconds`,
      ),
    );
  }
  return ok(allowanceSec);
}

/* ---------------------------------------------------------------------------
 * Presence — what "is this candidate still there?" means on the live board
 * ------------------------------------------------------------------------- */

/**
 * The runner heartbeats every 30s (Pass 3). Two missed beats is a lost
 * connection worth showing; one is a slow network. `stale` is the thing an
 * invigilator acts on, so it is deliberately not twitchy.
 */
export const PRESENCE_ONLINE_SEC = 75;
export const PRESENCE_STALE_SEC = 180;

export type Presence = 'online' | 'slow' | 'stale' | 'never_seen';

export function presenceFrom(lastSeenAtMs: number | null, nowMs: number): Presence {
  if (lastSeenAtMs === null || !Number.isFinite(lastSeenAtMs)) return 'never_seen';
  const age = (nowMs - lastSeenAtMs) / MS;
  if (age <= PRESENCE_ONLINE_SEC) return 'online';
  if (age <= PRESENCE_STALE_SEC) return 'slow';
  return 'stale';
}

/** Answered / total as a whole percentage, for the live board's progress column. */
export function progressPercent(answered: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const done = Math.max(0, Math.min(Math.trunc(answered), Math.trunc(total)));
  return Math.round((done / Math.trunc(total)) * 100);
}
