import { ROUTE_GROUP_HOME, type RouteGroup, type SessionProfile } from '@/lib/contracts';
import { allowedGroups, heldRoles } from '@/lib/auth/roles';
import type { IconName } from './icons';

/**
 * What the console sidebar offers.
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
 * ## Every item here is a route that exists
 *
 * A nav item is a promise that there is something at the other end of it, and a
 * link to a 404 is a worse experience than a shorter menu. The menus below are
 * the reference prototype's, label for label and in its order; an item appears
 * here only once its route has been built.
 *
 * Pure. No I/O, no React — it is a list of links.
 */

/**
 * Which drawing sits beside a label — a key into the icon set rather than a
 * component, because this module is imported by a Server Component and must
 * stay free of JSX. `sidebar-nav.tsx` resolves it.
 */
export type NavIcon = IconName;

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  /**
   * When true, the item is "current" only on an exact path match. Used for a
   * section's own index, so `/examiner` does not light up on `/examiner/exams`.
   */
  exact?: boolean;
}

export interface NavSection {
  /** The role name shown in the WORKSPACE switcher box. */
  label: string;
  /** The uppercase rail label above the links, e.g. "STUDENT WORKSPACE". */
  railLabel: string;
  group: RouteGroup;
  href: string;
  items: NavItem[];
}

/*
  The reference's Administrator menu, item for item.

  Three of its fourteen — Proctoring policies, Live proctoring and Identity
  reviews — are the INVIGILATION console, which in this portal is a workspace of
  its own with six screens of its own (a hall, a live board, five audited
  actions). An administrator holds the invigilator group, so these link straight
  into it rather than being duplicated behind `/admin/`: the reference merges
  them only because it has one flat page list and no notion of a hall.
*/
const ADMIN: NavItem[] = [
  { href: '/admin', label: 'Overview', icon: 'home', exact: true },
  { href: '/admin/exams', label: 'Examinations', icon: 'file' },
  { href: '/admin/exams/new', label: 'Create examination', icon: 'plus' },
  { href: '/admin/banks', label: 'Question bank', icon: 'book' },
  { href: '/admin/import', label: 'Import questions', icon: 'upload' },
  { href: '/admin/students', label: 'Student management', icon: 'users' },
  { href: '/admin/schedules', label: 'Schedules & batches', icon: 'calendar' },
  { href: '/invigilator/policies', label: 'Proctoring policies', icon: 'shield' },
  { href: '/invigilator', label: 'Live proctoring', icon: 'monitor' },
  { href: '/invigilator/identity', label: 'Identity reviews', icon: 'id' },
  { href: '/admin/grading', label: 'Evaluation', icon: 'edit' },
  { href: '/admin/results', label: 'Results & analytics', icon: 'chart' },
  { href: '/admin/settings', label: 'System settings', icon: 'settings' },
  { href: '/admin/audit', label: 'Audit logs', icon: 'lock' },
];

/*
  The reference's Faculty menu, item for item:
  Faculty overview · Question bank · Create examination · Import questions ·
  Answer evaluation · Results & analytics · Examinations.

  Schedules is here too, which the reference's Faculty menu lacks: in this
  portal an examiner is the person who schedules their own sitting, and a menu
  that hid it would mean a published paper nobody could sit.
*/
const EXAMINER: NavItem[] = [
  { href: '/examiner', label: 'Faculty overview', icon: 'home', exact: true },
  { href: '/examiner/banks', label: 'Question bank', icon: 'book' },
  { href: '/examiner/exams/new', label: 'Create examination', icon: 'plus' },
  { href: '/examiner/import', label: 'Import questions', icon: 'upload' },
  { href: '/examiner/grading', label: 'Answer evaluation', icon: 'edit' },
  { href: '/examiner/results', label: 'Results & analytics', icon: 'chart' },
  { href: '/examiner/exams', label: 'Examinations', icon: 'file' },
  { href: '/examiner/schedules', label: 'Schedules & batches', icon: 'calendar' },
];

/*
  The reference's Invigilator menu, item for item:
  Live overview · Incident review · Identity verification · Student sessions ·
  Proctoring policies · Help centre.
*/
const INVIGILATOR: NavItem[] = [
  { href: '/invigilator', label: 'Live overview', icon: 'home', exact: true },
  { href: '/invigilator/incidents', label: 'Incident review', icon: 'alert' },
  { href: '/invigilator/identity', label: 'Identity verification', icon: 'id' },
  { href: '/invigilator/sessions', label: 'Candidate sessions', icon: 'users' },
  { href: '/invigilator/policies', label: 'Proctoring policies', icon: 'shield' },
  { href: '/invigilator/help', label: 'Help centre', icon: 'help' },
];

/*
  The reference's Student menu, item for item:
  Dashboard · My examinations · Exam schedule · My results · Practice test ·
  My profile · Help centre.
*/
const STUDENT: NavItem[] = [
  { href: '/student', label: 'Dashboard', icon: 'home', exact: true },
  { href: '/student/exams', label: 'My examinations', icon: 'file' },
  { href: '/student/schedule', label: 'Exam schedule', icon: 'calendar' },
  { href: '/student/results', label: 'My results', icon: 'chart' },
  { href: '/student/practice', label: 'Practice test', icon: 'book' },
  { href: '/student/profile', label: 'My profile', icon: 'user' },
  { href: '/student/help', label: 'Help centre', icon: 'help' },
];

const BY_GROUP: Record<RouteGroup, NavItem[]> = {
  admin: ADMIN,
  examiner: EXAMINER,
  invigilator: INVIGILATOR,
  student: STUDENT,
};

/** The role name in the switcher box, matching the reference's wording. */
const GROUP_LABEL: Record<RouteGroup, string> = {
  admin: 'Administrator',
  examiner: 'Examiner',
  invigilator: 'Invigilator',
  student: 'Student',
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
  const onlyGrader =
    roles.has('grader') &&
    !roles.has('examiner') &&
    !roles.has('org_admin') &&
    !roles.has('super_admin');

  return allowedGroups(profile).map((group) => {
    const items =
      group === 'examiner' && onlyGrader
        ? EXAMINER.filter(
            (item) => item.href === '/examiner' || item.href === '/examiner/grading',
          )
        : BY_GROUP[group];

    const label = group === 'examiner' && onlyGrader ? 'Grader' : GROUP_LABEL[group];

    return {
      label,
      railLabel: `${label} workspace`,
      group,
      href: ROUTE_GROUP_HOME[group],
      items,
    };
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

/**
 * Which of a user's workspaces the current URL belongs to.
 *
 * Falls back to the first reachable one, which is what a user who has landed
 * somewhere outside any console (an error page, say) should see named in the
 * switcher — never an empty box.
 */
export function currentSection(sections: NavSection[], pathname: string): NavSection | undefined {
  return (
    sections.find(
      (section) => pathname === section.href || pathname.startsWith(`${section.href}/`),
    ) ?? sections[0]
  );
}
