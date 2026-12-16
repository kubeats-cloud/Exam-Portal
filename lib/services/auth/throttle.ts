import 'server-only';

import {
  accountKey,
  ipKey,
  loginLockSeconds,
  loginThrottleVerdict,
  type ThrottleVerdict,
} from '@/lib/engine';
import { createServiceRoleClient } from '@/lib/db/service';

/**
 * Login rate limiting, by ACCOUNT + IP (docs/BUILD-SPEC.md §13).
 *
 * > Rate-limit login by account + IP with capped backoff + invigilator unlock
 * > (never IP-only — labs share NAT).
 *
 * ## Why this is the one place a service-role client is used before a session
 *
 * Throttling has to happen BEFORE authentication — that is the entire point —
 * so there is no session to write as, and `login_attempts` has no grant for
 * `anon` or `authenticated` and no RLS policy at all. A table that names which
 * accounts are being guessed at, and from where, is not something an
 * unauthenticated caller should be able to read, write or probe. The three RPCs
 * underneath are granted to `service_role` only and refuse anyone else with
 * `app.is_system_caller()`.
 *
 * ## Where the policy lives
 *
 * In lib/engine: the free allowance, the doubling curve, the fifteen-minute cap
 * and the quiet-period reset are all unit-tested there. This module reads the
 * counter, asks the engine what the lock should be, and tells the database. The
 * database applies the number it is given and computes nothing.
 *
 * ## What this limiter does NOT defend against, stated plainly
 *
 * The address comes from `x-forwarded-for`, which is client-supplied. An
 * attacker who can set that header gets a fresh (account, ip) bucket per
 * request and walks straight past the lock. **The reverse proxy in front of
 * this app must overwrite the header with the real peer address** — that is a
 * deployment requirement, not an optional hardening.
 *
 * It is not fixable here by falling back to a per-account lock that ignores the
 * address: that would hand anyone a way to lock a named candidate out of their
 * own exam by failing their password six times, which is a worse attack than
 * the one it prevents. That trade-off is exactly why §13 specifies account+IP,
 * and it is why the invigilator unlock exists beside it.
 */

export interface ThrottleCheck extends ThrottleVerdict {
  accountKey: string;
  ipKey: string;
}

/**
 * One client per process, not one per sign-in.
 *
 * `createServiceRoleClient()` logs every bypass by design (Pass 0), and the
 * login path makes up to three throttle calls per attempt. Minting a client
 * each time turned a deliberate, readable warning into three lines of noise on
 * every login — which is how a warning stops being read. The reason is still
 * logged, once, the first time the throttle is used.
 */
let client: ReturnType<typeof createServiceRoleClient> | null = null;

function throttleClient() {
  client ??= createServiceRoleClient(
    'login throttling: the counter must be read and written BEFORE any session exists, and login_attempts is deliberately unreachable by anon and authenticated',
  );
  return client;
}

/**
 * May this (account, ip) pair attempt a sign-in?
 *
 * Fail-OPEN on an infrastructure error. A throttle that cannot read its counter
 * must not become an outage that stops a cohort sitting an exam: the risk it
 * manages is credential guessing, which is slow, and the risk of failing closed
 * is a hall of candidates locked out at 09:00. The failure is logged loudly.
 */
export async function checkLoginThrottle(
  email: string,
  ip: string | null,
): Promise<ThrottleCheck> {
  const account = accountKey(email);
  const bucketIp = ipKey(ip);

  const open: ThrottleCheck = {
    allowed: true,
    retryAfterSec: 0,
    effectiveFailures: 0,
    nextLockSec: 0,
    accountKey: account.ok ? account.value : '',
    ipKey: bucketIp,
  };

  if (!account.ok) return open;

  try {
    const { data, error } = await throttleClient().rpc('login_throttle_state', {
      p_account_key: account.value,
      p_ip_key: bucketIp,
    });

    if (error) {
      console.error('[auth.throttle] could not read the counter', error.message);
      return open;
    }

    const row = (data ?? {}) as {
      failures?: number;
      lockedUntil?: string | null;
      lastFailureAt?: string | null;
    };

    const verdict = loginThrottleVerdict(
      {
        failures: row.failures ?? 0,
        lockedUntilMs: row.lockedUntil ? Date.parse(row.lockedUntil) : null,
        lastFailureAtMs: row.lastFailureAt ? Date.parse(row.lastFailureAt) : null,
      },
      Date.now(),
    );

    return { ...verdict, accountKey: account.value, ipKey: bucketIp };
  } catch (cause) {
    console.error('[auth.throttle] check failed', cause);
    return open;
  }
}

/**
 * Records a failed sign-in and applies the lock the ENGINE computed.
 *
 * `effectiveFailures` comes from the check at the top of the same request, so
 * the lock is derived from the count that will exist after this failure. Two
 * simultaneous failures can race to the same value, which is harmless: the
 * database still increments atomically, and the next attempt reads the true
 * count.
 */
export async function recordLoginFailure(check: ThrottleCheck): Promise<void> {
  if (!check.accountKey) return;

  const failures = check.effectiveFailures + 1;
  const lockSec = loginLockSeconds(failures);

  try {
    const client = throttleClient();
    await client.rpc('login_throttle_fail', {
      p_account_key: check.accountKey,
      p_ip_key: check.ipKey,
      p_lock_sec: lockSec,
      // The quiet period has elapsed: this failure starts a fresh streak rather
      // than resuming one from last week.
      p_reset_count: check.effectiveFailures === 0,
    });

    if (lockSec > 0) {
      // Audited with a NULL actor, which is the honest record: nobody was signed
      // in. record_audit_event() requires a session, so this writes directly.
      await client.rpc('record_login_lock', {
        p_account_key: check.accountKey,
        p_ip_key: check.ipKey,
        p_lock_sec: lockSec,
      });
    }
  } catch (cause) {
    console.error('[auth.throttle] could not record a failure', cause);
  }
}

/** A successful sign-in clears the bucket — the limiter is for failures only. */
export async function clearLoginThrottle(check: ThrottleCheck): Promise<void> {
  if (!check.accountKey) return;
  try {
    await throttleClient().rpc('login_throttle_reset', {
      p_account_key: check.accountKey,
      p_ip_key: check.ipKey,
    });
  } catch (cause) {
    console.error('[auth.throttle] could not clear the counter', cause);
  }
}

/** The message a locked-out candidate sees. Deliberately says what to do next. */
export function lockoutMessage(retryAfterSec: number): string {
  const minutes = Math.ceil(retryAfterSec / 60);
  const wait =
    retryAfterSec < 60
      ? `${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'}`
      : `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return `Too many failed sign-in attempts from this computer. Try again in ${wait}, or ask an invigilator to unlock your account.`;
}
