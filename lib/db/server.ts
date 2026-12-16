import 'server-only';

import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { publicEnv } from './env';
import type { Database } from './types';

/**
 * Anon client for Server Components, Server Actions and route handlers. It reads
 * and refreshes the session from cookies and therefore runs **as the signed-in
 * user**: RLS applies to every statement.
 *
 * Prefer this everywhere. Reach for lib/db/service.ts only when RLS must be
 * bypassed deliberately (docs/BUILD-SPEC.md §5).
 */
export async function createClient() {
  const env = publicEnv();
  const cookieStore = await cookies();

  return createServerClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          } catch {
            // Called from a Server Component, where cookies are read-only.
            // middleware.ts refreshes the session, so this is safe to ignore.
          }
        },
      },
    },
  );
}
