'use client';

import { createBrowserClient } from '@supabase/ssr';
import { publicEnv } from './env';
import type { Database } from './types';

/**
 * Anon client for the browser. Carries the signed-in user's JWT, so every query
 * is subject to RLS. This is the ONLY Supabase client that may reach client code.
 */
export function createClient() {
  const env = publicEnv();
  return createBrowserClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  );
}
