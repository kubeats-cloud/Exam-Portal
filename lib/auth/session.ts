import 'server-only';

import { createClient } from '@/lib/db/server';
import { RoleGrant, SessionProfile } from '@/lib/contracts';

/**
 * Loads the signed-in user's profile and role grants.
 *
 * Reads run as the user, so the profile row comes back via the
 * `profiles_select_own` policy and the grants via `user_roles_select_own`:
 * RLS is doing the real work, this is just the shape the UI needs.
 */
export async function getSessionProfile(): Promise<SessionProfile | null> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const [{ data: profile }, { data: grants }] = await Promise.all([
    supabase.from('profiles').select('id, org_id, full_name, status').eq('id', user.id).maybeSingle(),
    supabase.from('user_roles').select('role_key, scope_type, scope_id').eq('user_id', user.id),
  ]);

  if (!profile) return null;

  // Unknown role keys are dropped rather than trusted.
  const roles = (grants ?? []).flatMap((g) => {
    const parsed = RoleGrant.safeParse(g);
    return parsed.success ? [parsed.data] : [];
  });

  // `status` is a CHECK constraint in Postgres, so the generated type widens it
  // to `string`. Parse rather than cast: an unexpected value should fail loudly
  // here, not leak into a route guard.
  const parsed = SessionProfile.safeParse({
    id: profile.id,
    email: user.email ?? '',
    org_id: profile.org_id,
    full_name: profile.full_name,
    status: profile.status,
    roles,
  });

  if (!parsed.success) {
    console.error('[session] profile failed validation', parsed.error.issues);
    return null;
  }

  return parsed.data;
}
