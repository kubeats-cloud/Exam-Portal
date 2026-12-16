/**
 * Database types.
 *
 * `database.types.ts` is generated from the live local schema — regenerate it
 * after every migration:
 *
 *   npm run db:types     # supabase gen types typescript > lib/db/database.types.ts
 *
 * This module re-exports it and adds the row aliases the app actually reads, so
 * callers import from `@/lib/db/types` and never from the generated file.
 */
export type { Database, Json } from './database.types';

import type { Database } from './database.types';

type Tables = Database['public']['Tables'];

export type OrgRow = Tables['orgs']['Row'];
export type ProfileRow = Tables['profiles']['Row'];
export type RoleRow = Tables['roles']['Row'];
export type UserRoleRow = Tables['user_roles']['Row'];
export type CohortRow = Tables['cohorts']['Row'];
export type CohortMemberRow = Tables['cohort_members']['Row'];
export type AuditLogRowDb = Tables['audit_log']['Row'];

/**
 * audit_log is append-only in the database (no UPDATE/DELETE policy, revoked
 * grants, statement triggers). The generated types cannot express that, so the
 * app's own insert type is narrowed here and updates are not modelled at all.
 */
export type AuditLogInsert = Tables['audit_log']['Insert'];

/* --- Pass 5: integrity + invigilation ------------------------------------ */

/**
 * integrity_events and invigilator_actions are append-only in the database
 * (UPDATE/TRUNCATE triggers, no write grant for `authenticated`, and every write
 * routed through a SECURITY DEFINER function). Like audit_log, the generated
 * types cannot express that — only the Row shape is re-exported, so nothing in
 * the app is tempted to build an insert payload by hand.
 */
export type IntegrityEventRow = Tables['integrity_events']['Row'];
export type InvigilatorActionRow = Tables['invigilator_actions']['Row'];

/**
 * login_attempts has no `authenticated` grant and no RLS policy at all: a table
 * naming which accounts are being guessed at is service-role business. The alias
 * exists for the worker and the tests that prove it is unreachable.
 */
export type LoginAttemptRow = Tables['login_attempts']['Row'];
