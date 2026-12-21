import { z } from 'zod';
import { Uuid } from './primitives';

/** Mirrors public.roles seeded in supabase/migrations/0001_init.sql. */
export const RoleKey = z.enum([
  'super_admin',
  'org_admin',
  'examiner',
  'reviewer',
  'grader',
  'invigilator',
  'analyst',
  'student',
]);
export type RoleKey = z.infer<typeof RoleKey>;

/** Mirrors the scope_type check constraint on public.user_roles. */
export const ScopeType = z.enum(['global', 'org', 'exam', 'centre']);
export type ScopeType = z.infer<typeof ScopeType>;

export const RoleGrant = z.object({
  role_key: RoleKey,
  scope_type: ScopeType,
  scope_id: Uuid.nullable(),
});
export type RoleGrant = z.infer<typeof RoleGrant>;

/** The four role-gated route groups under app/. */
export const RouteGroup = z.enum(['admin', 'examiner', 'invigilator', 'student']);
export type RouteGroup = z.infer<typeof RouteGroup>;

/**
 * Which roles may enter which route group. The single source of truth for
 * route gating — lib/auth/guard.ts and the group layouts both read this.
 */
export const ROUTE_GROUP_ROLES = {
  admin: ['super_admin', 'org_admin'],
  /**
   * `analyst` is here from the integration pass, for exactly the reason
   * `examiner` is in `invigilator` below: to match the authority the database
   * already grants. `app.is_results_staff()` (migration 0007) admits an analyst
   * to `results`, `grades` and `schedule_analytics`, and before this they had no
   * route group at all — so the one role whose entire purpose is the results
   * screen signed in and landed on `/no-access`. A role the database authorises
   * and the router does not is the worst of both: the data is reachable by API
   * and unreachable by a human.
   *
   * It widens no RLS policy. `navSectionsFor()` offers an analyst the overview
   * and Results & analytics, and every row on both is still decided in Postgres.
   */
  examiner: ['super_admin', 'org_admin', 'examiner', 'reviewer', 'grader', 'analyst'],
  /**
   * `examiner` is here from Pass 5, to match the authority the database
   * actually grants: `app.can_invigilate_attempt()` admits the exam's examiner,
   * because in a small department the person who set the paper is the person
   * standing in the lab. A console an authorised role cannot open is a worse
   * bug than one it can.
   *
   * `reviewer` and `grader` are deliberately NOT here, for the same reason
   * `can_invigilate_attempt()` excludes them: reading a paper and ending
   * somebody's exam are different authorities.
   */
  invigilator: ['super_admin', 'org_admin', 'examiner', 'invigilator'],
  student: ['student'],
} as const satisfies Record<RouteGroup, readonly RoleKey[]>;

/** Landing route for a user, most privileged group first. */
export const ROUTE_GROUP_HOME = {
  admin: '/admin',
  examiner: '/examiner',
  invigilator: '/invigilator',
  student: '/student',
} as const satisfies Record<RouteGroup, string>;

export const SessionProfile = z.object({
  id: Uuid,
  email: z.email(),
  org_id: Uuid.nullable(),
  full_name: z.string(),
  status: z.enum(['active', 'invited', 'suspended']),
  roles: z.array(RoleGrant),
});
export type SessionProfile = z.infer<typeof SessionProfile>;
