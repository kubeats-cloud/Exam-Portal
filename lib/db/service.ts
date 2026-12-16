import 'server-only';

import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { publicEnv, serviceEnv } from './env';
import type { Database } from './types';

/**
 * ⚠️ SERVICE-ROLE CLIENT — BYPASSES ROW LEVEL SECURITY.
 *
 * docs/BUILD-SPEC.md §5: use this only where RLS must be bypassed deliberately
 * (controlled admin RPCs, the seed, worker jobs that act for the system). Never
 * for routine reads or bulk writes on behalf of a signed-in user — write as that
 * user through lib/db/server.ts so RLS still applies.
 *
 * eslint's no-restricted-imports blocks this module everywhere except
 * lib/services/**, worker/** and tests/**; `import 'server-only'` makes a client
 * bundle that reaches it fail the build.
 *
 * `reason` is required and logged, so every bypass leaves a trace in the console
 * and a grep-able justification in the code.
 */
export function createServiceRoleClient(reason: string) {
  if (!reason || reason.trim().length < 8) {
    throw new Error(
      'createServiceRoleClient(reason) requires a reason explaining why RLS must be bypassed.',
    );
  }

  const { NEXT_PUBLIC_SUPABASE_URL } = publicEnv();
  const { SUPABASE_SERVICE_ROLE_KEY } = serviceEnv();

  if (process.env.NODE_ENV !== 'test') {
    console.warn(`[service-role] RLS bypassed: ${reason}`);
  }

  return createSupabaseClient<Database>(NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { 'x-service-role-reason': reason.slice(0, 120) } },
  });
}
