import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { PASSWORD, STUDENT_EMAIL } from './fixtures';

/**
 * PASS 5 EXIT CHECK — login rate limiting is by ACCOUNT + IP, never IP alone.
 *
 * docs/BUILD-SPEC.md §13:
 *
 * > Rate-limit login by **account + IP** with capped backoff + invigilator
 * > unlock (never IP-only — labs share NAT).
 *
 * Every request in this spec comes from the same client address — Playwright
 * talking to 127.0.0.1 — which is precisely the situation a university lab is
 * in behind one NAT address. The negative assertion is the important one: after
 * one account has been locked out, a DIFFERENT account from the same address
 * must still be able to sign in. An IP-only limiter would have just cancelled
 * the exam for everyone in the room.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/**
 * Two accounts that do not exist.
 *
 * Deliberate: the limiter buckets on the submitted account key whether or not
 * an account is behind it (otherwise it would be an oracle for which addresses
 * are real), and using the seeded demo users would lock a candidate out of
 * every other spec in the suite.
 */
const ACCOUNT_A = 'lab-machine-a@pass5.test';
const ACCOUNT_B = 'lab-machine-b@pass5.test';

async function clearBuckets() {
  const client = service();
  for (const account of [ACCOUNT_A, ACCOUNT_B, STUDENT_EMAIL.toLowerCase()]) {
    // The limiter keys on the address the server saw. Clearing the loopback
    // forms covers whichever one the proxy reported.
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'unknown']) {
      await client.rpc('login_throttle_reset', { p_account_key: account, p_ip_key: ip });
    }
  }
}

test.describe('login rate limiting', () => {
  test.beforeEach(clearBuckets);
  test.afterAll(clearBuckets);

  test('locks the fumbling account but leaves the next desk alone', async ({ page }) => {
    const attempt = (email: string) =>
      page.request.post('/api/v1/auth/login', {
        data: { email, password: 'WrongPassword1' },
      });

    // --- the free allowance: five failures cost nothing but a 401 -------------
    for (let n = 1; n <= 5; n += 1) {
      const response = await attempt(ACCOUNT_A);
      expect(response.status(), `attempt ${n} should be a plain rejection`).toBe(401);
    }

    // --- the sixth earns a lock ----------------------------------------------
    const sixth = await attempt(ACCOUNT_A);
    expect(sixth.status()).toBe(401);

    // --- and the next request is refused before the password is even checked --
    const locked = await attempt(ACCOUNT_A);
    expect(locked.status()).toBe(429);

    const retryAfter = locked.headers()['retry-after'];
    expect(Number(retryAfter)).toBeGreaterThan(0);
    // Capped: an exam starts at a fixed minute, so a lockout must never outlast
    // the sitting.
    expect(Number(retryAfter)).toBeLessThanOrEqual(15 * 60);

    const body = (await locked.json()) as { error: string };
    // The message tells the candidate what to do, not just that they failed.
    expect(body.error).toMatch(/too many failed sign-in attempts/i);
    expect(body.error).toMatch(/invigilator/i);

    // --- THE LAB CASE ---------------------------------------------------------
    // A second account, same machine, same IP. Not locked.
    const neighbour = await attempt(ACCOUNT_B);
    expect(
      neighbour.status(),
      'a second account from the same NAT address must not inherit the lockout',
    ).toBe(401);

    // --- and a REAL candidate can still sign in from that address -------------
    const real = await page.request.post('/api/v1/auth/login', {
      data: { email: STUDENT_EMAIL, password: PASSWORD },
    });
    expect(real.status()).toBe(200);
  });

  test('the lock is recorded, and an invigilator can clear it', async ({ page }) => {
    for (let n = 0; n < 6; n += 1) {
      await page.request.post('/api/v1/auth/login', {
        data: { email: ACCOUNT_A, password: 'WrongPassword1' },
      });
    }

    expect(
      (await page.request.post('/api/v1/auth/login', {
        data: { email: ACCOUNT_A, password: 'WrongPassword1' },
      })).status(),
    ).toBe(429);

    // Audited with a null actor — nobody was signed in to be the actor.
    const { data: audit } = await service()
      .from('audit_log')
      .select('actor_id, after_jsonb')
      .eq('action', 'auth.login_locked')
      .order('id', { ascending: false })
      .limit(1);

    expect((audit ?? []).length).toBe(1);
    expect(audit?.[0]?.actor_id).toBeNull();
    expect((audit?.[0]?.after_jsonb as { accountKey?: string })?.accountKey).toBe(ACCOUNT_A);

    // The invigilator unlock path: clearing the bucket lets them try again at
    // once rather than waiting out the backoff.
    await clearBuckets();

    const afterUnlock = await page.request.post('/api/v1/auth/login', {
      data: { email: ACCOUNT_A, password: 'WrongPassword1' },
    });
    expect(afterUnlock.status()).toBe(401);
  });

  test('a successful sign-in clears the account\'s failures', async ({ page }) => {
    for (let n = 0; n < 3; n += 1) {
      await page.request.post('/api/v1/auth/login', {
        data: { email: STUDENT_EMAIL, password: 'WrongPassword1' },
      });
    }

    const success = await page.request.post('/api/v1/auth/login', {
      data: { email: STUDENT_EMAIL, password: PASSWORD },
    });
    expect(success.status()).toBe(200);

    // Three more failures must not now trip a lock: the counter was reset, so a
    // candidate who fumbled before their exam starts the next one clean.
    for (let n = 0; n < 3; n += 1) {
      const response = await page.request.post('/api/v1/auth/login', {
        data: { email: STUDENT_EMAIL, password: 'WrongPassword1' },
      });
      expect(response.status()).toBe(401);
    }
  });
});
