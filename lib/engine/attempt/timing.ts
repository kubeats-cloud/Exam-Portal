import { fail, issue, ok, type Result } from '../result';

/**
 * Exam timing maths — pure, and the ONLY place deadlines are computed.
 *
 * Every function here takes time as an argument. The engine never reads a clock,
 * which is what makes the timer testable and what keeps the device clock out of
 * the picture entirely (docs/BUILD-SPEC.md §6: "Client timer = deadline_at −
 * server_now, never the device clock").
 *
 * All instants are epoch milliseconds (UTC). Services convert to and from ISO.
 */

export const MS = 1000;
export const MAX_DURATION_SEC = 24 * 3600;

/**
 * The time allowance in seconds, before any window clamp.
 *
 * This, not an absolute deadline, is what the start RPC is given. `started_at`
 * is set by Postgres's clock; if the service computed an absolute deadline from
 * Node's clock, the two would disagree by the round-trip time and every
 * candidate would silently lose those seconds of exam time — more on a loaded
 * server, which is exactly when it is least affordable. Handing over an
 * allowance lets the database derive both instants from one `now()`.
 *
 * The policy (duration × multiplier, floored to whole seconds) stays here; the
 * database only adds the number and clamps to the window.
 */
export function computeAllowanceSec(
  durationSec: number,
  timeMultiplier: number,
): Result<number> {
  if (!Number.isInteger(durationSec) || durationSec <= 0 || durationSec > MAX_DURATION_SEC) {
    return fail(
      issue('durationSec', 'out_of_range', `duration must be between 1 and ${MAX_DURATION_SEC} seconds`),
    );
  }
  if (!Number.isFinite(timeMultiplier) || timeMultiplier < 1 || timeMultiplier > 3) {
    return fail(issue('timeMultiplier', 'out_of_range', 'the time multiplier must be between 1 and 3'));
  }
  return ok(Math.floor(durationSec * timeMultiplier));
}

export interface DeadlineInput {
  /** When the candidate started, epoch ms. */
  startedAtMs: number;
  /** The exam's own duration in seconds. */
  durationSec: number;
  /** Accommodation multiplier, 1.0 = no extra time. */
  timeMultiplier: number;
  /** The schedule's hard close, epoch ms. The deadline can never exceed it. */
  closesAtMs: number;
}

export interface DeadlineResult {
  deadlineAtMs: number;
  /** The allowance actually granted, after the multiplier and the window clamp. */
  grantedSec: number;
  /** True when the schedule's close time cut the allowance short. */
  clampedToWindow: boolean;
}

/**
 * deadline = min(startedAt + duration × multiplier, schedule.closesAt)
 *
 * Exactly the rule in docs/BUILD-SPEC.md §6, step 2. The clamp matters: a
 * candidate who starts late cannot run past the close of the window, and a
 * candidate with extra time cannot either.
 */
export function computeDeadline(input: DeadlineInput): Result<DeadlineResult> {
  const { startedAtMs, durationSec, timeMultiplier, closesAtMs } = input;

  if (!Number.isFinite(startedAtMs)) {
    return fail(issue('startedAtMs', 'invalid_type', 'startedAt must be a finite timestamp'));
  }
  if (!Number.isFinite(closesAtMs)) {
    return fail(issue('closesAtMs', 'invalid_type', 'closesAt must be a finite timestamp'));
  }
  if (!Number.isInteger(durationSec) || durationSec <= 0 || durationSec > MAX_DURATION_SEC) {
    return fail(
      issue('durationSec', 'out_of_range', `duration must be between 1 and ${MAX_DURATION_SEC} seconds`),
    );
  }
  if (!Number.isFinite(timeMultiplier) || timeMultiplier < 1 || timeMultiplier > 3) {
    return fail(issue('timeMultiplier', 'out_of_range', 'the time multiplier must be between 1 and 3'));
  }
  if (closesAtMs <= startedAtMs) {
    return fail(
      issue('closesAtMs', 'inconsistent', 'the exam window has already closed'),
    );
  }

  // Round down to the second: a deadline is a wall-clock instant a candidate is
  // shown, not a sub-millisecond quantity.
  const allowanceSec = Math.floor(durationSec * timeMultiplier);
  const uncapped = startedAtMs + allowanceSec * MS;
  const deadlineAtMs = Math.min(uncapped, closesAtMs);

  return ok({
    deadlineAtMs,
    grantedSec: Math.floor((deadlineAtMs - startedAtMs) / MS),
    clampedToWindow: deadlineAtMs < uncapped,
  });
}

/** Milliseconds left, never negative. */
export function remainingMs(deadlineAtMs: number, serverNowMs: number): number {
  if (!Number.isFinite(deadlineAtMs) || !Number.isFinite(serverNowMs)) return 0;
  return Math.max(0, deadlineAtMs - serverNowMs);
}

export type TimerState = 'normal' | 'amber' | 'red' | 'expired';

export const AMBER_THRESHOLD_SEC = 10 * 60;
export const RED_THRESHOLD_SEC = 5 * 60;

/**
 * Which visual state the timer is in. Thresholds live here, not in the
 * component, so "amber at 10 minutes, red at 5" is a tested fact.
 */
export function timerState(remaining: number): TimerState {
  if (remaining <= 0) return 'expired';
  const seconds = remaining / MS;
  if (seconds <= RED_THRESHOLD_SEC) return 'red';
  if (seconds <= AMBER_THRESHOLD_SEC) return 'amber';
  return 'normal';
}

/** hh:mm:ss for the runner's large clock. */
export function formatRemaining(remaining: number): string {
  const total = Math.max(0, Math.floor(remaining / MS));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export interface StartWindow {
  opensAtMs: number;
  closesAtMs: number;
  /** 0 = no limit; otherwise how long after opening a start is still allowed. */
  lateStartLimitSec: number;
}

export type StartRefusal =
  | 'not_open_yet'
  | 'window_closed'
  | 'late_start_passed';

/** Whether a candidate may start right now, and if not, why. */
export function canStart(
  window: StartWindow,
  nowMs: number,
): { allowed: true } | { allowed: false; reason: StartRefusal } {
  if (nowMs < window.opensAtMs) return { allowed: false, reason: 'not_open_yet' };
  if (nowMs >= window.closesAtMs) return { allowed: false, reason: 'window_closed' };

  if (
    window.lateStartLimitSec > 0 &&
    nowMs > window.opensAtMs + window.lateStartLimitSec * MS
  ) {
    return { allowed: false, reason: 'late_start_passed' };
  }

  return { allowed: true };
}

/** When the delayed auto-submit job should fire. */
export function autoSubmitAtMs(deadlineAtMs: number, graceSec: number): number {
  const grace = Number.isFinite(graceSec) && graceSec > 0 ? Math.floor(graceSec) : 0;
  return deadlineAtMs + grace * MS;
}

/**
 * Whether a write arriving now is still inside the allowance.
 *
 * The grace period exists so a save that left the browser just before the
 * deadline is not lost to network latency; it is not extra exam time.
 */
export function isWithinGrace(
  deadlineAtMs: number,
  graceSec: number,
  nowMs: number,
): boolean {
  return nowMs <= autoSubmitAtMs(deadlineAtMs, graceSec);
}

/**
 * The client's offset from server time.
 *
 * The runner calls this once per sync and then measures elapsed time with a
 * MONOTONIC clock, so a device whose wall clock is wrong — or is changed
 * mid-exam — still shows the right countdown.
 */
export function clockOffsetMs(serverNowMs: number, deviceNowMs: number): number {
  return serverNowMs - deviceNowMs;
}

/** Remaining time from a sync point plus monotonic elapsed time since it. */
export function remainingFromSync(
  deadlineAtMs: number,
  syncedServerNowMs: number,
  elapsedSinceSyncMs: number,
): number {
  return remainingMs(deadlineAtMs, syncedServerNowMs + Math.max(0, elapsedSinceSyncMs));
}
