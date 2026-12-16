import 'server-only';

import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { getSessionProfile } from '@/lib/auth/session';
import type { SessionProfile } from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Boilerplate shared by the Pass 2 route handlers: resolve the session, validate
 * the path parameter, parse the body. Keeps each handler to "validate, delegate,
 * respond" — the rule that route handlers hold no business logic.
 */

export type ServiceFail = { error: string; status: number; details?: unknown };

export interface RouteContext {
  profile: SessionProfile;
  supabase: SupabaseClient<Database>;
}

export async function withSession(): Promise<RouteContext | NextResponse> {
  const profile = await getSessionProfile();
  if (!profile) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const supabase = await createClient();
  return { profile, supabase };
}

export function badId(name: string) {
  return NextResponse.json({ error: `${name} must be a UUID` }, { status: 400 });
}

export function checkUuid(value: string, name: string): string | NextResponse {
  const parsed = Uuid.safeParse(value);
  return parsed.success ? parsed.data : badId(name);
}

export async function readJson(request: Request): Promise<unknown | NextResponse> {
  try {
    return await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be valid JSON' }, { status: 400 });
  }
}

export function isResponse(value: unknown): value is NextResponse {
  return value instanceof NextResponse;
}

/** Turns a service failure into its HTTP response. */
export function failed(outcome: ServiceFail) {
  return NextResponse.json(
    { error: outcome.error, details: outcome.details ?? null },
    { status: outcome.status },
  );
}
