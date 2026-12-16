import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { LoginInput } from '@/lib/contracts';
import { clientIp, parseJson, serverError } from '@/lib/services/http';
import { recordAuditEvent } from '@/lib/services/audit';
import {
  checkLoginThrottle,
  clearLoginThrottle,
  lockoutMessage,
  recordLoginFailure,
} from '@/lib/services/auth/throttle';
import { getSessionProfile } from '@/lib/auth/session';
import { homeFor } from '@/lib/auth/roles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/auth/login — email + password sign-in.
 *
 * Thin by design: throttle (Pass 5) → validate (Zod) → sign in (Supabase Auth)
 * → append audit event → hand back where to go. The role→route decision comes
 * from lib/auth/roles, and the backoff curve from lib/engine.
 *
 * The rate limit is bucketed by (ACCOUNT, IP), never by IP alone
 * (docs/BUILD-SPEC.md §13). A university lab sits behind one NAT address, so an
 * IP-only limiter would lock a room of sixty candidates out of their exam
 * because one of them mistyped a password — which is why the test suite asserts
 * the negative: a second account from the same address is unaffected.
 */
export async function POST(request: Request) {
  const parsed = await parseJson(request, LoginInput);
  if (!parsed.ok) return parsed.response;

  const { email, password, redirectTo } = parsed.data;
  const ip = clientIp(request);

  try {
    const throttle = await checkLoginThrottle(email, ip);

    if (!throttle.allowed) {
      return NextResponse.json(
        { error: lockoutMessage(throttle.retryAfterSec), retryAfterSec: throttle.retryAfterSec },
        { status: 429, headers: { 'retry-after': String(throttle.retryAfterSec) } },
      );
    }

    const supabase = await createClient();
    const { error } = await supabase.auth.signInWithPassword({ email, password });

    if (error) {
      await recordLoginFailure(throttle);
      // Deliberately generic: never reveal whether the account exists.
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }

    const profile = await getSessionProfile();
    if (!profile) {
      return serverError('Signed in but no profile row exists for this user');
    }

    if (profile.status !== 'active') {
      await supabase.auth.signOut();
      return NextResponse.json({ error: 'This account is not active' }, { status: 403 });
    }

    // The right credentials clear the bucket. A candidate who fumbled their
    // password twice and then got it right starts their next sitting clean.
    await clearLoginThrottle(throttle);

    // Exit check: a successful login appends to the append-only audit_log,
    // written as the signed-in user so RLS applies.
    const audit = await recordAuditEvent(supabase, {
      action: 'auth.login',
      entity: 'session',
      entityId: profile.id,
      after: { roles: profile.roles.map((r) => r.role_key) },
      ip,
      userAgent: request.headers.get('user-agent'),
    });
    if ('error' in audit) {
      console.error('[audit] failed to record auth.login', audit.error);
    }

    return NextResponse.json({ ok: true, redirectTo: redirectTo ?? homeFor(profile) });
  } catch (cause) {
    console.error('[auth.login]', cause);
    return serverError('Sign in failed');
  }
}
