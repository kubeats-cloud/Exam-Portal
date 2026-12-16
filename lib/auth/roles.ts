import {
  ROUTE_GROUP_HOME,
  ROUTE_GROUP_ROLES,
  type RoleKey,
  type RouteGroup,
  type SessionProfile,
} from '@/lib/contracts';

/**
 * Pure role helpers. No I/O, no framework — importable from the worker, tests
 * and middleware alike. The authoritative check is still RLS in Postgres; this
 * is the UI-side half of the two-layer rule (docs/BUILD-SPEC.md §5).
 */

export function heldRoles(profile: Pick<SessionProfile, 'roles'>): RoleKey[] {
  return [...new Set(profile.roles.map((r) => r.role_key))];
}

export function hasAnyRole(
  profile: Pick<SessionProfile, 'roles'>,
  allowed: readonly RoleKey[],
): boolean {
  const held = new Set(heldRoles(profile));
  return allowed.some((role) => held.has(role));
}

export function canEnter(profile: Pick<SessionProfile, 'roles'>, group: RouteGroup): boolean {
  return hasAnyRole(profile, ROUTE_GROUP_ROLES[group]);
}

/** Route groups this user may enter, most privileged first. */
export function allowedGroups(profile: Pick<SessionProfile, 'roles'>): RouteGroup[] {
  const order: RouteGroup[] = ['admin', 'examiner', 'invigilator', 'student'];
  return order.filter((group) => canEnter(profile, group));
}

/** Where to send a user after login. */
export function homeFor(profile: Pick<SessionProfile, 'roles'>): string {
  const [first] = allowedGroups(profile);
  return first ? ROUTE_GROUP_HOME[first] : '/no-access';
}

/** Maps a pathname to its route group, or null for ungated routes. */
export function groupForPath(pathname: string): RouteGroup | null {
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return 'admin';
  if (pathname === '/examiner' || pathname.startsWith('/examiner/')) return 'examiner';
  if (pathname === '/invigilator' || pathname.startsWith('/invigilator/')) return 'invigilator';
  if (pathname === '/student' || pathname.startsWith('/student/')) return 'student';
  return null;
}
