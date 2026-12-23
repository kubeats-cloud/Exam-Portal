import {
  ROUTE_GROUP_HOME,
  type RoleKey,
  type RouteGroup,
  type SessionProfile,
} from '@/lib/contracts';
import { allowedGroups, hasAnyRole, heldRoles } from '@/lib/auth/roles';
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

  Cohorts is an ADDITION to the reference's list (§E #2). The reference has no
  such screen because it has no eligibility model at all; this portal assigns a
  sitting to a cohort, so the group has to be creatable by whoever schedules the
  paper. It sits beside Student management, which is where somebody looks for it.
*/
const ADMIN: NavItem[] = [
  { href: '/admin', label: 'Overview', icon: 'home', exact: true },
  { href: '/admin/exams', label: 'Examinations', icon: 'file' },
  { href: '/admin/exams/new', label: 'Create examination', icon: 'plus' },
  { href: '/admin/banks', label: 'Question bank', icon: 'book' },
  { href: '/admin/import', label: 'Import questions', icon: 'upload' },
  { href: '/admin/students', label: 'Student management', icon: 'users' },
  { href: '/admin/cohorts', label: 'Cohorts', icon: 'id' },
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

  Cohorts is the second such addition, and for the same reason: the sitting an
  examiner schedules is assigned to a COHORT, `cohorts_insert_staff` names the
  role, and until the §E #2 work there was no screen at all — so the group a
  schedule needs could only be made by a developer. It sits after Schedules
  because that is what sends people looking for it. Neither item appears for
  `reviewer`, `grader` or `analyst`: FACULTY_SUBSET lists no `/examiner/cohorts`
  for any of them, which is also what makes `canOffer()` withhold the controls
  inside the screen's own body.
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
  { href: '/examiner/cohorts', label: 'Cohorts', icon: 'id' },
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
 * The Faculty menu as it is offered to a role that holds only part of it.
 *
 * ## Why three roles share one route group and not one menu
 *
 * `ROUTE_GROUP_ROLES.examiner` admits five roles besides the administrators,
 * and they do NOT have the same authority once inside:
 *
 *   * `grader` — `app.can_grade_schedule()` and nothing else. No bank (Pass 1's
 *     `app.can_access_bank()` is owner-or-org-admin), no exam, no schedule.
 *   * `reviewer` — org-wide READ from the Pass 2 carry-over fix, and no
 *     authoring and no marking: `app.can_record_mark()` excludes the role for
 *     the same reason Pass 5 separated invigilating from reviewing.
 *   * `analyst` — `app.is_results_staff()` only: results, grades, analytics.
 *
 * So each gets the subset of the menu whose destinations its own role can
 * actually use. This remains navigation and not authorisation — `requireGroup()`
 * and RLS decide, and over-offering a link only ever ends at the refusal it
 * always did — but a menu of seven items where six answer 403 is a menu that
 * teaches people the portal is broken.
 *
 * The order is preserved from `EXAMINER`, so an administrator and a reviewer
 * read the same list in the same order, one of them shorter.
 */
const FACULTY_SUBSET: Partial<Record<RoleKey, { label: string; hrefs: readonly string[] }>> = {
  grader: {
    label: 'Grader',
    hrefs: ['/examiner', '/examiner/grading'],
  },
  reviewer: {
    label: 'Reviewer',
    hrefs: [
      '/examiner',
      '/examiner/banks',
      '/examiner/results',
      '/examiner/exams',
      '/examiner/schedules',
    ],
  },
  analyst: {
    label: 'Analyst',
    hrefs: ['/examiner', '/examiner/results'],
  },
};

/** Roles that hold the whole Faculty menu. */
const FULL_FACULTY: readonly RoleKey[] = ['super_admin', 'org_admin', 'examiner'];

/**
 * Offer the Create, Add and Edit controls? The write policies on banks, exams
 * and sittings admit these three roles only: a reviewer reads all of it and can
 * change none.
 */
export function canAuthor(profile: Pick<SessionProfile, 'roles'>): boolean {
  return hasAnyRole(profile, FULL_FACULTY);
}

/** The subsets this user's partial roles add up to; empty for a full holder. */
function facultySubsets(
  profile: Pick<SessionProfile, 'roles'>,
): Array<{ label: string; hrefs: readonly string[] }> {
  const roles = new Set(heldRoles(profile));
  if (FULL_FACULTY.some((role) => roles.has(role))) return [];

  return (Object.keys(FACULTY_SUBSET) as RoleKey[])
    .filter((role) => roles.has(role))
    .map((role) => FACULTY_SUBSET[role]!);
}

/**
 * May this user be OFFERED a link to `href`?
 *
 * The same question the sidebar answers, asked by a screen's own body — because
 * a menu trimmed to two items beside a page whose buttons go to the other six is
 * no better than the untrimmed menu. The Faculty overview is the case: it is one
 * component serving a full examiner and a grader alike, and its "Create
 * examination" button and its "Marking" link are promises a partial role cannot
 * keep.
 *
 * Permissive by default: a route no subset mentions (the invigilator console,
 * the student portal, an export) is offered, because this trims the one menu
 * whose roles are known to differ and is not a second authorisation layer.
 * `requireGroup()` and RLS are still the answer to "may they".
 */
export function canOffer(profile: Pick<SessionProfile, 'roles'>, href: string): boolean {
  const subsets = facultySubsets(profile);
  if (subsets.length === 0) return true;
  if (!href.startsWith('/examiner')) return true;

  const allowed = new Set(subsets.flatMap((subset) => subset.hrefs));
  /*
    A deep link is offered when its SECTION is: `/examiner/grading/<id>` is the
    marking screen a grader is sent to from the queue they are allowed.

    `/examiner` itself is exact-only, and that is the whole correctness of this
    function. Every subset contains the console's own home, so treating it as a
    prefix like the rest made every `/examiner/*` route allowed for every role —
    which is the Pass-14 `exact: true` distinction, and it was wrong here until
    the tests below asked.
  */
  return [...allowed].some((base) =>
    base === ROUTE_GROUP_HOME.examiner
      ? href === base
      : href === base || href.startsWith(`${base}/`),
  );
}

/**
 * The sections this user's roles reach, most privileged first.
 *
 * Where somebody holds two partial roles — a grader who is also an analyst —
 * they get the UNION of the two subsets, because each half is a thing they can
 * genuinely do.
 */
export function navSectionsFor(profile: Pick<SessionProfile, 'roles'>): NavSection[] {
  const subsets = facultySubsets(profile);

  return allowedGroups(profile).map((group) => {
    if (group !== 'examiner' || subsets.length === 0) {
      return {
        label: GROUP_LABEL[group],
        railLabel: `${GROUP_LABEL[group]} workspace`,
        group,
        href: ROUTE_GROUP_HOME[group],
        items: BY_GROUP[group],
      };
    }

    const allowed = new Set(subsets.flatMap((subset) => subset.hrefs));
    const label =
      subsets.length === 1 ? subsets[0]!.label : GROUP_LABEL.examiner;

    return {
      label,
      railLabel: `${label} workspace`,
      group,
      href: ROUTE_GROUP_HOME[group],
      items: EXAMINER.filter((item) => allowed.has(item.href)),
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
 *
 * The LONGEST matching item wins: on `/examiner/exams/new` that is "Create
 * exam" and not "Examinations" as well.
 */
export function isCurrent(item: NavItem, pathname: string): boolean {
  if (item.exact) return pathname === item.href;
  if (!isUnder(item.href, pathname)) return false;
  return !Object.values(BY_GROUP)
    .flat()
    .some(
      (other) =>
        !other.exact && other.href.length > item.href.length && isUnder(other.href, pathname),
    );
}

function isUnder(href: string, pathname: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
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
