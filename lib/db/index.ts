/**
 * lib/db — Supabase clients, deliberately isolated.
 *
 *   ./browser  anon client for 'use client' code        — RLS enforced
 *   ./server   anon client for RSC / route handlers     — RLS enforced
 *   ./service  service-role client                      — RLS BYPASSED
 *
 * This barrel intentionally does NOT re-export ./service: a bypass should always
 * be an explicit, visible import from the module that needs it.
 */
export type { Database, Json } from './types';
export { publicEnv, serviceEnv } from './env';
