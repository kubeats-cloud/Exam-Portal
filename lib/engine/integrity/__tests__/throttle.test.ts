import { describe, expect, it } from 'vitest';
import {
  LOGIN_BACKOFF_BASE_SEC,
  LOGIN_BACKOFF_CAP_SEC,
  LOGIN_FAILURE_WINDOW_SEC,
  LOGIN_FREE_ATTEMPTS,
  accountKey,
  ipKey,
  loginLockSeconds,
  loginThrottleVerdict,
} from '../index';

const NOW = Date.parse('2026-05-01T09:00:00.000Z');

describe('loginLockSeconds', () => {
  it('costs nothing inside the free allowance', () => {
    for (let failures = 0; failures <= LOGIN_FREE_ATTEMPTS; failures += 1) {
      expect(loginLockSeconds(failures)).toBe(0);
    }
  });

  it('backs off exponentially past it', () => {
    expect(loginLockSeconds(LOGIN_FREE_ATTEMPTS + 1)).toBe(LOGIN_BACKOFF_BASE_SEC);
    expect(loginLockSeconds(LOGIN_FREE_ATTEMPTS + 2)).toBe(LOGIN_BACKOFF_BASE_SEC * 2);
    expect(loginLockSeconds(LOGIN_FREE_ATTEMPTS + 3)).toBe(LOGIN_BACKOFF_BASE_SEC * 4);
  });

  it('is CAPPED — an exam starts at a fixed minute', () => {
    expect(loginLockSeconds(LOGIN_FREE_ATTEMPTS + 20)).toBe(LOGIN_BACKOFF_CAP_SEC);
    expect(loginLockSeconds(5_000)).toBe(LOGIN_BACKOFF_CAP_SEC);
    expect(loginLockSeconds(Number.MAX_SAFE_INTEGER)).toBe(LOGIN_BACKOFF_CAP_SEC);
  });

  it('never returns a non-finite or negative lock', () => {
    for (const failures of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const lock = loginLockSeconds(failures);
      expect(Number.isFinite(lock)).toBe(true);
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(lock).toBeLessThanOrEqual(LOGIN_BACKOFF_CAP_SEC);
    }
  });
});

describe('loginThrottleVerdict', () => {
  it('allows a clean pair', () => {
    expect(
      loginThrottleVerdict({ failures: 0, lockedUntilMs: null, lastFailureAtMs: null }, NOW),
    ).toEqual({ allowed: true, retryAfterSec: 0, effectiveFailures: 0, nextLockSec: 0 });
  });

  it('refuses while the lock stands and says for how long', () => {
    const verdict = loginThrottleVerdict(
      { failures: 6, lockedUntilMs: NOW + 30_000, lastFailureAtMs: NOW - 1000 },
      NOW,
    );
    expect(verdict.allowed).toBe(false);
    expect(verdict.retryAfterSec).toBe(30);
  });

  it('rounds the wait UP, so Retry-After never says zero while locked', () => {
    const verdict = loginThrottleVerdict(
      { failures: 6, lockedUntilMs: NOW + 1, lastFailureAtMs: NOW },
      NOW,
    );
    expect(verdict.allowed).toBe(false);
    expect(verdict.retryAfterSec).toBe(1);
  });

  it('allows again the instant the lock expires', () => {
    const verdict = loginThrottleVerdict(
      { failures: 6, lockedUntilMs: NOW, lastFailureAtMs: NOW - 30_000 },
      NOW,
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.retryAfterSec).toBe(0);
  });

  it('forgets the failure count after a quiet hour', () => {
    const verdict = loginThrottleVerdict(
      {
        failures: 20,
        lockedUntilMs: null,
        lastFailureAtMs: NOW - (LOGIN_FAILURE_WINDOW_SEC + 1) * 1000,
      },
      NOW,
    );
    expect(verdict.effectiveFailures).toBe(0);
    // A candidate who struggled yesterday starts today with the full allowance.
    expect(verdict.nextLockSec).toBe(0);
  });

  it('reports the lock a further failure would earn, so the DB is told, not asked', () => {
    const verdict = loginThrottleVerdict(
      { failures: LOGIN_FREE_ATTEMPTS, lockedUntilMs: null, lastFailureAtMs: NOW - 1000 },
      NOW,
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.nextLockSec).toBe(LOGIN_BACKOFF_BASE_SEC);
  });
});

describe('bucket keys', () => {
  it('folds case and whitespace so the shift key is not a way round the limiter', () => {
    const a = accountKey('  Student@Demo.Test ');
    expect(a.ok && a.value).toBe('student@demo.test');
  });

  it('refuses an empty or absurd account key', () => {
    expect(accountKey('').ok).toBe(false);
    expect(accountKey(`${'a'.repeat(300)}@x.test`).ok).toBe(false);
  });

  it('buckets an unidentifiable caller rather than exempting them', () => {
    // The lab's NAT address is a real bucket; a forged header is not allowed to
    // mint an unlimited one.
    expect(ipKey(null)).toBe('unknown');
    expect(ipKey('')).toBe('unknown');
    expect(ipKey('not an ip; drop table')).toBe('unknown');
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('2001:DB8::1')).toBe('2001:db8::1');
  });
});

describe('the lab case — the reason this is account+IP and never IP-only', () => {
  /**
   * Sixty candidates sit in one lab behind one NAT address. One of them
   * fat-fingers their password until they are locked out. The other fifty-nine
   * must be able to sign in, because an IP-only limiter would have just
   * cancelled the exam.
   */
  it('locks the fumbling pair and leaves the next desk alone', () => {
    const labIp = ipKey('198.51.100.7');

    const fumbler = { key: `${(accountKey('a@x.test') as { value: string }).value}|${labIp}` };
    const neighbour = { key: `${(accountKey('b@x.test') as { value: string }).value}|${labIp}` };

    // Different buckets, same address.
    expect(fumbler.key).not.toBe(neighbour.key);

    const fumblerVerdict = loginThrottleVerdict(
      { failures: 8, lockedUntilMs: NOW + 120_000, lastFailureAtMs: NOW },
      NOW,
    );
    const neighbourVerdict = loginThrottleVerdict(
      { failures: 0, lockedUntilMs: null, lastFailureAtMs: null },
      NOW,
    );

    expect(fumblerVerdict.allowed).toBe(false);
    expect(neighbourVerdict.allowed).toBe(true);
  });
});
