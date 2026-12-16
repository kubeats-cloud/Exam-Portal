/**
 * Pass 0 exit check, executed against a running app.
 *
 *   npm run dev          # terminal 1
 *   npm run smoke:login  # terminal 2
 *
 * For every seeded role it asserts that:
 *   1. POST /api/v1/auth/login succeeds and routes to the right console,
 *   2. the session cookie opens that console (HTTP 200),
 *   3. a console the role must not reach redirects away,
 *   4. GET /api/v1/me reports the expected role grants,
 *   5. the login appended a row to the append-only audit_log.
 *
 * Exits non-zero on the first failure.
 */
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:3000';
const DOMAIN = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';
const PASSWORD = process.env.SEED_PASSWORD ?? 'DemoExam2026';

const CASES = [
  { local: 'superadmin', role: 'super_admin', home: '/admin', forbidden: '/student' },
  { local: 'admin', role: 'org_admin', home: '/admin', forbidden: '/student' },
  { local: 'examiner', role: 'examiner', home: '/examiner', forbidden: '/admin' },
  { local: 'invigilator', role: 'invigilator', home: '/invigilator', forbidden: '/examiner' },
  { local: 'student', role: 'student', home: '/student', forbidden: '/admin' },
];

let failures = 0;

const pass = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  console.error(`  ✗ ${msg}`);
  failures += 1;
};
const check = (cond, msg) => (cond ? pass(msg) : fail(msg));

/** Collects Set-Cookie into a single Cookie header value. */
function jarFrom(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  const jar = new Map();
  for (const cookie of raw) {
    const [pair] = cookie.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function auditCount(serviceDb, userId) {
  const { count, error } = await serviceDb
    .from('audit_log')
    .select('id', { count: 'exact', head: true })
    .eq('actor_id', userId)
    .eq('action', 'auth.login');
  if (error) throw new Error(`audit count failed: ${error.message}`);
  return count ?? 0;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.error('✗ Missing Supabase env. See .env.example.');
    process.exit(1);
  }

  // Service role here is read-only verification of what the app wrote — the
  // app itself never uses it for this (docs/BUILD-SPEC.md §5).
  const serviceDb = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`Smoke-testing ${BASE}\n`);

  // Rejected credentials must not open a session.
  const bad = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `student@${DOMAIN}`, password: 'WrongPassword1' }),
  });
  console.log('wrong password');
  check(bad.status === 401, `rejected with 401 (got ${bad.status})`);

  // Unvalidated input must be rejected by Zod, not by Supabase.
  const malformed = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'not-an-email', password: 'x' }),
  });
  console.log('malformed input');
  check(malformed.status === 400, `rejected with 400 by Zod (got ${malformed.status})`);

  // Anonymous access to a gated console must redirect to /login.
  const anonAdmin = await fetch(`${BASE}/admin`, { redirect: 'manual' });
  console.log('anonymous /admin');
  check(
    anonAdmin.status >= 300 && anonAdmin.status < 400,
    `redirected to login (got ${anonAdmin.status} → ${anonAdmin.headers.get('location') ?? '—'})`,
  );

  for (const testCase of CASES) {
    const email = `${testCase.local}@${DOMAIN}`;
    console.log(`\n${testCase.role} (${email})`);

    const { data: userList } = await serviceDb.auth.admin.listUsers({ page: 1, perPage: 200 });
    const user = userList.users.find((u) => u.email === email);
    if (!user) {
      fail(`seeded user not found — run npm run db:seed`);
      continue;
    }
    const before = await auditCount(serviceDb, user.id);

    const login = await fetch(`${BASE}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    const body = await login.json().catch(() => ({}));

    check(login.ok, `login 200 (got ${login.status}${login.ok ? '' : `: ${body.error}`})`);
    if (!login.ok) continue;

    check(body.redirectTo === testCase.home, `routed to ${testCase.home} (got ${body.redirectTo})`);

    const cookie = jarFrom(login);
    check(cookie.length > 0, 'session cookie issued');

    const home = await fetch(`${BASE}${testCase.home}`, {
      headers: { cookie },
      redirect: 'manual',
    });
    check(home.status === 200, `${testCase.home} renders 200 (got ${home.status})`);

    const denied = await fetch(`${BASE}${testCase.forbidden}`, {
      headers: { cookie },
      redirect: 'manual',
    });
    check(
      denied.status >= 300 && denied.status < 400,
      `${testCase.forbidden} denied (got ${denied.status} → ${denied.headers.get('location') ?? '—'})`,
    );

    const me = await fetch(`${BASE}/api/v1/me`, { headers: { cookie } });
    const profile = await me.json().catch(() => ({}));
    const roles = (profile.roles ?? []).map((r) => r.role_key);
    check(roles.includes(testCase.role), `/api/v1/me reports ${testCase.role} (got ${roles})`);

    const after = await auditCount(serviceDb, user.id);
    check(after === before + 1, `audit_log recorded auth.login (${before} → ${after})`);

    const logout = await fetch(`${BASE}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    check(logout.ok, `logout 200 (got ${logout.status})`);
  }

  console.log(
    failures === 0
      ? '\n✓ Pass 0 exit check: login works for every role and audit_log records it.'
      : `\n✗ ${failures} check(s) failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error(`✗ smoke-login: ${cause?.message ?? cause}`);
  process.exit(1);
});
