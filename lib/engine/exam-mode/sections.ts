import { fail, issue, ok, type Result } from '../result';
import { computeAllowanceSec, MS, remainingMs } from '../attempt/timing';
import type {
  ResolvedExamMode,
  SectionLockReason,
  SectionRuntime,
  SectionStatus,
} from './types';

/**
 * Per-section timing maths - the section clock, and when a section closes.
 *
 * Pure, and time is always an argument. Everything here mirrors the discipline
 * the whole-exam clock established in Pass 3:
 *
 *   * The ENGINE computes an ALLOWANCE in seconds; the DATABASE turns it into
 *     `started_at` and `deadline_at` from one `now()`. Sending an absolute
 *     deadline computed in Node would be short by the round-trip time, and a
 *     candidate would silently lose those seconds of section time.
 *   * A section deadline is CLAMPED to the attempt's own deadline. A section
 *     clock cannot run past the end of the paper, however generous its duration,
 *     and a late starter cannot gain time by entering a section late.
 *   * The client's countdown is `deadlineAt - serverNow`, never the device
 *     clock; `remainingMs` is shared with the whole-exam timer so the two cannot
 *     disagree about what "left" means.
 *
 * ## Why GRACE applies per section
 *
 * The whole-exam path accepts a write up to `deadline + grace` so that a save
 * which left the browser just before the deadline is not lost to network
 * latency. A section write needs exactly the same allowance for exactly the same
 * reason, so the attempt's own `grace_sec` is used - not a second number an
 * author would have to set, and not zero.
 */

export const MAX_SECTION_DURATION_SEC = 24 * 3600;

/**
 * The section's allowance in seconds: duration x multiplier.
 *
 * Deliberately a delegation rather than a second implementation. An
 * accommodation that gives a candidate 1.5x on the paper has to give them 1.5x
 * on each of its sections, or per-section timing would quietly withdraw the
 * accommodation it is sitting underneath - and two functions that must agree
 * about `floor(duration x multiplier)` would be two places for that to drift.
 */
export function sectionAllowanceSec(
  durationSec: number,
  timeMultiplier: number,
): Result<number> {
  return computeAllowanceSec(durationSec, timeMultiplier);
}

export interface SectionDeadlineInput {
  /** When the candidate entered the section, epoch ms (Postgres's clock). */
  startedAtMs: number;
  /** The section's own duration in seconds. */
  durationSec: number;
  timeMultiplier: number;
  /** The attempt's deadline. A section can never run past it. */
  attemptDeadlineAtMs: number;
}

export interface SectionDeadlineResult {
  deadlineAtMs: number;
  /** The allowance actually granted, after the multiplier and the clamp. */
  grantedSec: number;
  /** True when the attempt's own deadline cut this section short. */
  clampedToAttempt: boolean;
}

export function computeSectionDeadline(
  input: SectionDeadlineInput,
): Result<SectionDeadlineResult> {
  const { startedAtMs, durationSec, timeMultiplier, attemptDeadlineAtMs } = input;

  if (!Number.isFinite(startedAtMs)) {
    return fail(issue('startedAtMs', 'invalid_type', 'startedAt must be a finite timestamp'));
  }
  if (!Number.isFinite(attemptDeadlineAtMs)) {
    return fail(
      issue('attemptDeadlineAtMs', 'invalid_type', "the attempt's deadline must be a finite timestamp"),
    );
  }
  if (
    !Number.isInteger(durationSec) ||
    durationSec <= 0 ||
    durationSec > MAX_SECTION_DURATION_SEC
  ) {
    return fail(
      issue(
        'durationSec',
        'out_of_range',
        `a section duration must be between 1 and ${MAX_SECTION_DURATION_SEC} seconds`,
      ),
    );
  }
  if (!Number.isFinite(timeMultiplier) || timeMultiplier < 1 || timeMultiplier > 3) {
    return fail(issue('timeMultiplier', 'out_of_range', 'the time multiplier must be between 1 and 3'));
  }
  if (attemptDeadlineAtMs <= startedAtMs) {
    return fail(
      issue(
        'attemptDeadlineAtMs',
        'inconsistent',
        'the exam deadline has already passed, so no section time can be allowed',
      ),
    );
  }

  const allowanceSec = Math.floor(durationSec * timeMultiplier);
  const uncapped = startedAtMs + allowanceSec * MS;
  const deadlineAtMs = Math.min(uncapped, attemptDeadlineAtMs);

  return ok({
    deadlineAtMs,
    grantedSec: Math.floor((deadlineAtMs - startedAtMs) / MS),
    clampedToAttempt: deadlineAtMs < uncapped,
  });
}

/**
 * When a section's lock should be APPLIED: its deadline plus grace.
 *
 * The same instant `autoSubmitAtMs()` gives the whole exam, and the instant the
 * delayed BullMQ job is armed for. Null when the section has no clock running,
 * which is the case for every section of an exam-timed paper.
 */
export function sectionLockAtMs(
  runtime: Pick<SectionRuntime, 'deadlineAtMs'>,
  graceSec: number,
): number | null {
  if (runtime.deadlineAtMs === null || !Number.isFinite(runtime.deadlineAtMs)) return null;
  const grace = Number.isFinite(graceSec) && graceSec > 0 ? Math.floor(graceSec) : 0;
  return runtime.deadlineAtMs + grace * MS;
}

/**
 * What this section is, right now.
 *
 * `expired` and `locked` are different FACTS and the same REFUSAL. A section
 * whose clock has run out is closed whether or not the lock row has been
 * written: the delayed job may not have fired, Redis may be down, or the
 * candidate may have been offline for the whole of it. Time is what closes a
 * section; the lock is the server's record of having noticed.
 */
export function sectionStatus(
  runtime: SectionRuntime,
  graceSec: number,
  nowMs: number,
): SectionStatus {
  if (runtime.lockedAtMs !== null) return 'locked';
  if (runtime.startedAtMs === null) return 'not_started';

  const lockAt = sectionLockAtMs(runtime, graceSec);
  if (lockAt !== null && nowMs > lockAt) return 'expired';

  return 'active';
}

/** May a response for an item in this section still be written? */
export function sectionAcceptsWrites(
  runtime: SectionRuntime,
  graceSec: number,
  nowMs: number,
): boolean {
  const status = sectionStatus(runtime, graceSec, nowMs);
  // `not_started` accepts writes: entering a section is what starts its clock,
  // and a paper with no section state at all (free + exam-timed, which is every
  // exam published before this pass) must behave exactly as it did in Pass 3.
  return status === 'active' || status === 'not_started';
}

/** Milliseconds left on this section's own clock. 0 when it has none. */
export function sectionRemainingMs(runtime: SectionRuntime, nowMs: number): number {
  if (runtime.lockedAtMs !== null) return 0;
  if (runtime.deadlineAtMs === null) return 0;
  return remainingMs(runtime.deadlineAtMs, nowMs);
}

/**
 * Every section whose clock has run out and whose lock has not been recorded.
 *
 * This is the sweeper's question, asked of state the caller already has. The
 * database asks the same question in `due_sections()`, which is the path that
 * works when nobody is looking at the page - this one is for the service and the
 * tests.
 */
export function sectionsDueToLock(
  runtimes: readonly SectionRuntime[],
  graceSec: number,
  nowMs: number,
): SectionRuntime[] {
  return runtimes.filter((runtime) => sectionStatus(runtime, graceSec, nowMs) === 'expired');
}

/**
 * The next section the candidate may open, in authored order.
 *
 * Under SECTIONAL navigation this is the one they are sent to when a section
 * locks: the first that is not locked and not expired. Null means every section
 * is closed, which is the state in which the paper is finished whether or not
 * the candidate has pressed submit.
 */
export function nextOpenSection(
  runtimes: readonly SectionRuntime[],
  graceSec: number,
  nowMs: number,
): SectionRuntime | null {
  const ordered = [...runtimes].sort((a, b) => a.ord - b.ord);
  for (const runtime of ordered) {
    const status = sectionStatus(runtime, graceSec, nowMs);
    if (status === 'active' || status === 'not_started') return runtime;
  }
  return null;
}

/**
 * The section the candidate is IN: the one that is started and still open.
 *
 * Under sectional navigation there is at most one, because entering a section
 * locks the one before it. Under free navigation with per-section timing several
 * clocks can be running at once - a candidate who has visited three sections has
 * started three clocks - so the EARLIEST open one is reported as current, which
 * is the one whose timer the header shows when nothing else is selected.
 */
export function currentSection(
  runtimes: readonly SectionRuntime[],
  graceSec: number,
  nowMs: number,
): SectionRuntime | null {
  const ordered = [...runtimes].sort((a, b) => a.ord - b.ord);
  return (
    ordered.find((runtime) => sectionStatus(runtime, graceSec, nowMs) === 'active') ?? null
  );
}

export interface SectionEntryDecision {
  allowed: boolean;
  /** Set when the entry is refused; a sentence for the candidate. */
  message?: string;
  /** True when entering starts this section's clock for the first time. */
  startsClock: boolean;
  /** Sections that entering this one will LOCK (sectional, no re-entry). */
  locks: SectionRuntime[];
}

/**
 * May the candidate enter this section, and what does entering cost them?
 *
 * The `locks` list is the load-bearing part: under sectional navigation without
 * re-entry, opening a later section closes every earlier one that is still open,
 * and the runner has to be able to say exactly which before it asks the
 * candidate to confirm. "Are you sure?" with no object is not a question.
 */
export function canEnterSection(input: {
  mode: ResolvedExamMode;
  sections: readonly SectionRuntime[];
  sectionId: string;
  graceSec: number;
  nowMs: number;
}): SectionEntryDecision {
  const { mode, sections, sectionId, graceSec, nowMs } = input;
  const target = sections.find((section) => section.sectionId === sectionId);

  if (!target) {
    return {
      allowed: false,
      message: 'That section is not part of this paper.',
      startsClock: false,
      locks: [],
    };
  }

  const status = sectionStatus(target, graceSec, nowMs);
  if (status === 'locked' || status === 'expired') {
    return {
      allowed: false,
      message:
        target.lockReason === 'expired' || status === 'expired'
          ? `The time for "${target.title}" has ended, so it can no longer be opened.`
          : `"${target.title}" has been completed and cannot be reopened.`,
      startsClock: false,
      locks: [],
    };
  }

  const startsClock = target.startedAtMs === null && target.durationSec !== null;

  if (mode.navigation !== 'sectional') {
    return { allowed: true, startsClock, locks: [] };
  }

  /**
   * SECTIONAL. Sections are attempted in order, so a candidate may open the
   * first section that is still open and nothing beyond it. Skipping ahead over
   * an open section would silently forfeit it - the candidate would not have
   * chosen that, and under no re-entry they could not undo it.
   */
  const next = nextOpenSection(sections, graceSec, nowMs);
  if (next && next.sectionId !== target.sectionId) {
    return {
      allowed: false,
      message: `You must finish "${next.title}" before moving on to "${target.title}".`,
      startsClock: false,
      locks: [],
    };
  }

  const locks = mode.allowSectionReentry
    ? []
    : sections.filter(
        (section) =>
          section.ord < target.ord &&
          sectionStatus(section, graceSec, nowMs) !== 'locked' &&
          sectionStatus(section, graceSec, nowMs) !== 'expired',
      );

  return { allowed: true, startsClock, locks };
}

/**
 * The reason to record when the candidate leaves a section under sectional
 * navigation.
 *
 * Two reasons, and the distinction is what an appeal turns on: `expired` means
 * the server's clock closed it, `submitted` means the candidate chose to. A
 * third, `advanced`, is what the server records for a section the candidate left
 * BEHIND by opening a later one, rather than finishing it in place.
 */
export function lockReasonForLeaving(deliberate: boolean): SectionLockReason {
  return deliberate ? 'submitted' : 'advanced';
}
