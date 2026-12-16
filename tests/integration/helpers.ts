import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';

/**
 * Integration helpers. These talk to the LOCAL Supabase stack started by
 * `npm run db:start` and seeded by `npm run db:seed`.
 *
 * Every assertion about RLS is made with an anon client carrying a real user JWT
 * — the same path the app takes — so the policies are genuinely under test.
 */

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
export const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
export const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

export const DOMAIN = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';
export const PASSWORD = process.env.SEED_PASSWORD ?? 'DemoExam2026';

export const hasLocalSupabase = Boolean(SUPABASE_URL && ANON_KEY && SERVICE_KEY);

export const demoEmail = (local: string) => `${local}@${DOMAIN}`;

/** Anon client, signed in as a seeded demo user. RLS applies to everything it does. */
export async function signInAs(local: string): Promise<SupabaseClient<Database>> {
  const client = createClient<Database>(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error } = await client.auth.signInWithPassword({
    email: demoEmail(local),
    password: PASSWORD,
  });
  if (error) {
    throw new Error(
      `Cannot sign in as ${demoEmail(local)}: ${error.message}. ` +
        'Run `npm run db:start && npm run db:seed` first.',
    );
  }
  return client;
}

/**
 * Signs a test client out WITHOUT revoking the user's other sessions.
 *
 * supabase.auth.signOut() defaults to scope 'global', which revokes every
 * refresh token for that user — including the session another test file is
 * holding for the same demo user. Test files run in parallel, so a global
 * sign-out makes unrelated suites fail with `permission denied` as their
 * client silently degrades to the anon role. Always sign out locally in tests.
 */
export async function signOutLocal(client: SupabaseClient<Database> | undefined) {
  await client?.auth.signOut({ scope: 'local' });
}

/** Anon client with no session at all. */
export function anonClient(): SupabaseClient<Database> {
  return createClient<Database>(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Service-role client — RLS bypassed. Used only to assert what RLS hides. */
export function serviceClient(): SupabaseClient<Database> {
  return createClient<Database>(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
