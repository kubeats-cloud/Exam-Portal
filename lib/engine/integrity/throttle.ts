import { fail, issue, ok, type Result } from '../result';

/**
 * Login rate limiting (docs/BUILD-SPEC.md §13).
 *
 * > Rate-limit login by **account + IP** with capped backoff + invigilator
 * > unlock (never IP-only — labs share NAT).
 *
 * The parenthesis is the whole design. An on-campus lab sits behind one NAT
 * address, so an IP-only limiter locks out a room of sixty candidates the moment
 * one of them fumbles their password five times. The bucket is therefore the
 * PAIR (account, ip): a fumbling candidate is slowed on the machine they are
 * sitting at, and the student at the next desk is unaffected.
 *
 * Pure, so the numbers below are facts a test can assert rather than constants
 * buried in a SQL function. The database stores the counter and applies the lock
 * window it is handed — it does not decide how long the window is.
 */

/** Failures allowed before any lock. Enough for a fat-fingered password. */
export const LOGIN_FREE_ATTEMPTS = 5;
/** The first lock, in seconds. Doubles per further failure. */
export const LOGIN_BACKOFF_BASE_SEC = 30;
/**
 * The cap. An exam starts at a fixed minute and a candidate locked out for an
 * hour has missed it, so the ceiling is deliberately short: fifteen minutes is
 * long enough to make scripted guessing pointless and short enough that an
 * invigilator walking over can simply wait rather than unlock.
 */
export const LOGIN_BACKOFF_CAP_SEC = 15 * 60;
/** A quiet period after which the failure count is forgotten entirely. */
export const LOGIN_FAILURE_WINDOW_SEC = 60 * 60;

/**
 * How long to lock the (account, ip) pair after `failures` consecutive failures.
 *
 * Returns 0 while the free allowance is unspent — the common case of someone
 * mistyping a password twice must cost them nothing.
 */
export function loginLockSeconds(failures: number): number {
  const count = Math.trunc(failures);
  if (!Number.isFinite(count) || count <= LOGIN_FREE_ATTEMPTS) return 0;

  const over = count - LOGIN_FREE_ATTEMPTS;
  // 30s, 60s, 120s, 240s, … capped. Math.min before the exponent would overflow
  // on an absurd count, so clamp the exponent itself.
  const exponent = Math.min(over - 1, 20);
  return Math.min(LOGIN_BACKOFF_BASE_SEC * 2 ** exponent, LOGIN_BACKOFF_CAP_SEC);
}

export interface ThrottleState {
  failures: number;
  /** Epoch ms, or null when the pair is not locked. */
  lockedUntilMs: number | null;
  /** Epoch ms of the most recent failure, or null. */
  lastFailureAtMs: number | null;
}

export interface ThrottleVerdict {
  allowed: boolean;
  /** Seconds the caller must wait. 0 when allowed. Feeds `Retry-After`. */
  retryAfterSec: number;
  /** Failures that still count, after the quiet-period reset. */
  effectiveFailures: number;
  /** The lock that would apply if THIS attempt also fails. */
  nextLockSec: number;
}

/**
 * May this (account, ip) pair try to sign in right now?
 *
 * Also reports the lock that a further failure would earn, so the caller can
 * hand that number to the database rather than the database computing a policy.
 */
export function loginThrottleVerdict(state: ThrottleState, nowMs: number): ThrottleVerdict {
  const stale =
    state.lastFailureAtMs !== null &&
    nowMs - state.lastFailureAtMs > LOGIN_FAILURE_WINDOW_SEC * 1000;

  const effectiveFailures = stale ? 0 : Math.max(0, Math.trunc(state.failures));

  const locked = state.lockedUntilMs !== null && state.lockedUntilMs > nowMs;
  const retryAfterSec = locked
    ? Math.max(1, Math.ceil(((state.lockedUntilMs as number) - nowMs) / 1000))
    : 0;

  return {
    allowed: !locked,
    retryAfterSec,
    effectiveFailures,
    nextLockSec: loginLockSeconds(effectiveFailures + 1),
  };
}

/**
 * The bucket key for an account.
 *
 * Lower-cased and trimmed so `Student@X` and `student@x ` share a bucket — the
 * alternative is a limiter you walk around with the shift key.
 */
export function accountKey(email: string): Result<string> {
  const key = String(email ?? '').trim().toLowerCase();
  if (key.length === 0 || key.length > 254) {
    return fail(issue('email', 'out_of_range', 'an account key must be 1-254 characters'));
  }
  return ok(key);
}

/**
 * The bucket key for a client address.
 *
 * An absent or unparseable address becomes the single bucket `unknown` rather
 * than being skipped: a caller the proxy cannot identify must not get an
 * unlimited allowance. They share one bucket with every other unidentifiable
 * caller, which is strictly safer and, on a correctly configured deployment,
 * empty.
 */
export function ipKey(ip: string | null | undefined): string {
  const value = String(ip ?? '').trim();
  if (value.length === 0 || value.length > 64) return 'unknown';
  // Keep it to the characters an address can contain; anything else is a header
  // someone is playing with.
  return /^[0-9a-fA-F.:%\[\]]+$/.test(value) ? value.toLowerCase() : 'unknown';
}
