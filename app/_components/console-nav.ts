import { ROUTE_GROUP_HOME, type RouteGroup, type SessionProfile } from '@/lib/contracts';
import { allowedGroups, heldRoles } from '@/lib/auth/roles';

/**
 * What the console sidebar offers (Pass 14).
 *
 * ## This is navigation, not authorisation
 *
 * Every destination below is already gated twice — by `requireGroup()` in the
 * route group's layout and by RLS in Postgres. Hiding a link the user cannot
 * follow is a courtesy, so this module is allowed to be approximate in the
 * permissive direction and nothing is weakened if it is wrong: a link to a
 * console they may not enter ends at the same redirect it always did.
 *
 * It derives from `ROUTE_GROUP_ROLES` through `allowedGroups()`, the same
 * source the guards read, so the menu cannot drift away from the gate.
 *
 * Pure. No I/O, no React — it is a list of links.
 */

export interface NavItem {
  href: string;
  label: string;
  /** A glyph, rendered `aria-hidden`: the label is what is announced. */
  icon: string;
  /**
   * When true, the item is "current" only on an exact path match. Used for a
   * section's own index, so `/examiner` does not light up on `/examiner/exams`.
   */
  exact?: boolean;
}

export interface NavSection {
  label: string;
  items: NavItem[];
}

const ADMIN: NavItem[] = [
  { href: '/admin', label: 'Dashboard', icon: '▣', exact: true },
  { href: '/admin/audit', label: 'Audit log', icon: '🗒' },
];

const EXAMINER: NavItem[] = [
  { href: '/examiner', label: 'Dashboard', icon: '▣', exact: true },
  { href: '/examiner/banks', label: 'Question bank', icon: '📚' },
  { href: '/examiner/import', label: 'Import', icon: '⇪' },
  { href: '/examiner/exams', label: 'Exams', icon: '📝' },
  { href: '/examiner/schedules', label: 'Schedules', icon: '📅' },
  { href: '/examiner/grading', label: 'Grading queue', icon: '✍' },
];

const INVIGILATOR: NavItem[] = [
  { href: '/invigilator', label: 'Live sessions', icon: '👁', exact: true },
];

const STUDENT: NavItem[] = [
  { href: '/student', label: 'My exams', icon: '📝', exact: true },
  { href: '/student/results', label: 'My results', icon: '🏆' },
];

const BY_GROUP: Record<RouteGroup, NavItem[]> = {
  admin: ADMIN,
  examiner: EXAMINER,
  invigilator: INVIGILATOR,
  student: STUDENT,
};

const GROUP_LABEL: Record<RouteGroup, string> = {
  admin: 'Administration',
  examiner: 'Examinations',
  invigilator: 'Invigilation',
  student: 'My portal',
};

/**
 * The sections this user's roles reach, most privileged first.
 *
 * A `grader` is an interesting case: the group's roles admit them to
 * `(examiner)`, but the only thing in there they can actually use is the
 * marking queue — so they are given that, and not a question bank that would
 * answer 403. This is the same "a console an authorised role cannot open is a
 * worse bug than one it can" judgement `ROUTE_GROUP_ROLES` records, read from
 * the other end.
 */
export function navSectionsFor(profile: Pick<SessionProfile, 'roles'>): NavSection[] {
  const roles = new Set(heldRoles(profile));
  const onlyGrader = roles.has('grader') && !roles.has('examiner') && !roles.has('org_admin') && !roles.has('super_admin');

  return allowedGroups(profile).map((group) => {
    const items =
      group === 'examiner' && onlyGrader
        ? EXAMINER.filter((item) => item.href === '/examiner' || item.href === '/examiner/grading')
        : BY_GROUP[group];

    return { label: GROUP_LABEL[group], items };
  });
}

/** Where the brand mark in the header links to, for this user. */
export function homeHrefFor(profile: Pick<SessionProfile, 'roles'>): string {
  const [first] = allowedGroups(profile);
  return first ? ROUTE_GROUP_HOME[first] : '/';
}

/**
 * Is `href` the page at `pathname`?
 *
 * Prefix matching, so `/examiner/banks/<id>/new` still lights up "Question
 * bank" — with the boundary checked, because a naive `startsWith` would make
 * `/examiner/exams` match `/examiner/exams-archive` too.
 */
export function isCurrent(item: NavItem, pathname: string): boolean {
  if (item.exact) return pathname === item.href;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}
