import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RoleKey, type RoleGrant, type SessionProfile } from '@/lib/contracts';
import { canAuthor, canOffer, isCurrent, navSectionsFor } from '@/app/_components/console-nav';
import {
  allowedGroups,
  canEnter,
  groupForPath,
  hasAnyRole,
  heldRoles,
  homeFor,
} from '@/lib/auth/roles';

const ORG = '11111111-1111-4111-8111-111111111111';

function profile(...roles: RoleGrant[]): Pick<SessionProfile, 'roles'> {
  return { roles };
}

const orgRole = (role_key: RoleGrant['role_key']): RoleGrant => ({
  role_key,
  scope_type: 'org',
  scope_id: ORG,
});

describe('route gating', () => {
  it('lets an org admin into the admin console', () => {
    expect(canEnter(profile(orgRole('org_admin')), 'admin')).toBe(true);
  });

  it('keeps a student out of every staff console', () => {
    const student = profile(orgRole('student'));
    expect(canEnter(student, 'admin')).toBe(false);
    expect(canEnter(student, 'examiner')).toBe(false);
    expect(canEnter(student, 'invigilator')).toBe(false);
    expect(canEnter(student, 'student')).toBe(true);
  });

  it('keeps an examiner out of the admin and student consoles', () => {
    const examiner = profile(orgRole('examiner'));
    expect(canEnter(examiner, 'examiner')).toBe(true);
    expect(canEnter(examiner, 'admin')).toBe(false);
    expect(canEnter(examiner, 'student')).toBe(false);
  });

  it('keeps an invigilator out of authoring', () => {
    const invigilator = profile(orgRole('invigilator'));
    expect(canEnter(invigilator, 'invigilator')).toBe(true);
    expect(canEnter(invigilator, 'examiner')).toBe(false);
  });

  /**
   * Pass 5. An examiner may open the invigilator console, because
   * `app.can_invigilate_attempt()` admits them — in a small department the
   * person who set the paper is the person standing in the lab. The UI and the
   * database must agree about who may act; a console an authorised role cannot
   * open is a worse bug than one it can.
   */
  it('lets an examiner into the invigilator console, and a reviewer not', () => {
    expect(canEnter(profile(orgRole('examiner')), 'invigilator')).toBe(true);
    expect(canEnter(profile(orgRole('reviewer')), 'invigilator')).toBe(false);
    expect(canEnter(profile(orgRole('grader')), 'invigilator')).toBe(false);
  });

  it('gives a global super_admin every staff console but not the student one', () => {
    const superAdmin = profile({ role_key: 'super_admin', scope_type: 'global', scope_id: null });
    expect(allowedGroups(superAdmin)).toEqual(['admin', 'examiner', 'invigilator']);
  });

  it('grants nothing to a profile with no role', () => {
    const none = profile();
    expect(allowedGroups(none)).toEqual([]);
    expect(homeFor(none)).toBe('/no-access');
  });

  it('sends each role to its own landing route', () => {
    expect(homeFor(profile(orgRole('org_admin')))).toBe('/admin');
    expect(homeFor(profile(orgRole('examiner')))).toBe('/examiner');
    expect(homeFor(profile(orgRole('invigilator')))).toBe('/invigilator');
    expect(homeFor(profile(orgRole('student')))).toBe('/student');
  });

  it('prefers the most privileged console for a multi-role user', () => {
    expect(homeFor(profile(orgRole('student'), orgRole('org_admin')))).toBe('/admin');
  });
});

describe('role helpers', () => {
  it('de-duplicates roles held on several scopes', () => {
    const multi = profile(orgRole('examiner'), {
      role_key: 'examiner',
      scope_type: 'centre',
      scope_id: ORG,
    });
    expect(heldRoles(multi)).toEqual(['examiner']);
  });

  it('matches any of the allowed roles', () => {
    expect(hasAnyRole(profile(orgRole('grader')), ['examiner', 'grader'])).toBe(true);
    expect(hasAnyRole(profile(orgRole('grader')), ['examiner'])).toBe(false);
  });
});

describe('groupForPath', () => {
  it.each([
    ['/admin', 'admin'],
    ['/admin/audit', 'admin'],
    ['/examiner', 'examiner'],
    ['/invigilator/live', 'invigilator'],
    ['/student/exam/abc', 'student'],
  ])('maps %s to %s', (path, group) => {
    expect(groupForPath(path)).toBe(group);
  });

  it.each(['/', '/login', '/no-access', '/api/v1/me', '/administrator'])(
    'treats %s as ungated',
    (path) => {
      expect(groupForPath(path)).toBeNull();
    },
  );
});

/**
 * Role parity (integration pass).
 *
 * `analyst` held no route group for eleven passes: `is_results_staff()` in
 * migration 0007 gave the role `results`, `grades` and `schedule_analytics`, and
 * `allowedGroups()` returned `[]` — so the one role whose entire purpose is the
 * results screen signed in and was redirected to `/no-access`, with nothing on
 * the page to explain why. A role the database authorises and the router does
 * not is the worst of the two halves to get wrong: the data is reachable by API
 * and unreachable by a human.
 *
 * So this is the guard that makes "every role has a usable UI" mechanical. It
 * asserts over `RoleKey.options` rather than a list written here, which is the
 * point — a role added to the enum next year fails this test on the day it is
 * added rather than being discovered by whoever is given it.
 */
describe('role parity', () => {
  it('gives every seeded role at least one console to land in', () => {
    const homeless = RoleKey.options.filter(
      (role) => allowedGroups(profile(orgRole(role))).length === 0,
    );
    expect(homeless, 'a role with no route group lands on /no-access').toEqual([]);
  });

  it('sends the three read-only staff roles into the Faculty console', () => {
    for (const role of ['reviewer', 'grader', 'analyst'] as const) {
      expect(homeFor(profile(orgRole(role))), role).toBe('/examiner');
    }
  });
});

/**
 * The menu each partial role is offered.
 *
 * Navigation, not authorisation — `requireGroup()` and RLS decide, and
 * over-offering only ever ends at the refusal it always did. But a menu of
 * seven items where six answer 403 teaches people the portal is broken, so each
 * subset is pinned to the destinations that role's own database predicates can
 * actually reach.
 */
describe('console navigation per role', () => {
  const hrefs = (...roles: RoleGrant['role_key'][]) =>
    navSectionsFor(profile(...roles.map(orgRole)))
      .flatMap((section) => section.items)
      .map((item) => item.href);

  it('offers a grader the overview and the marking queue only', () => {
    expect(hrefs('grader')).toEqual(['/examiner', '/examiner/grading']);
  });

  it('offers an analyst the overview and results only', () => {
    expect(hrefs('analyst')).toEqual(['/examiner', '/examiner/results']);
  });

  /**
   * Cohort management (§E #2).
   *
   * The four write policies on `cohorts` and `cohort_members` name
   * `super_admin`, `org_admin` and `examiner`. The menu item must follow that
   * list and nothing wider: a reviewer and an analyst can READ every cohort
   * (`cohorts_select_own_org` is org-wide) and change none, so a Cohorts link in
   * their menu would be a promise the screen's own controls then withdraw.
   */
  it('offers Cohorts to an examiner and to nobody partial', () => {
    expect(hrefs('examiner')).toContain('/examiner/cohorts');
    expect(hrefs('org_admin')).toContain('/admin/cohorts');
    expect(hrefs('reviewer')).not.toContain('/examiner/cohorts');
    expect(hrefs('grader')).not.toContain('/examiner/cohorts');
    expect(hrefs('analyst')).not.toContain('/examiner/cohorts');
  });

  it('offers a reviewer reading and no authoring or marking', () => {
    const reviewer = hrefs('reviewer');
    expect(reviewer).toContain('/examiner/exams');
    expect(reviewer).toContain('/examiner/results');
    expect(reviewer).not.toContain('/examiner/exams/new');
    expect(reviewer).not.toContain('/examiner/import');
    expect(reviewer).not.toContain('/examiner/grading');
  });

  it('gives two partial roles the union of their subsets', () => {
    const both = hrefs('grader', 'analyst');
    expect(both).toContain('/examiner/grading');
    expect(both).toContain('/examiner/results');
    expect(both).not.toContain('/examiner/import');
  });

  it('leaves the full Faculty menu alone for an examiner', () => {
    expect(hrefs('examiner', 'grader')).toContain('/examiner/import');
  });

  it('names the workspace after the single partial role it is for', () => {
    expect(navSectionsFor(profile(orgRole('analyst')))[0]?.label).toBe('Analyst');
    expect(navSectionsFor(profile(orgRole('grader')))[0]?.label).toBe('Grader');
    expect(navSectionsFor(profile(orgRole('examiner')))[0]?.label).toBe('Examiner');
  });

  it('never offers a nav item whose route does not exist', () => {
    /*
      A nav item is a promise that there is something at the other end of it.
      Checked against the filesystem rather than a list, so a renamed route
      fails here instead of 404ing for whoever clicks it.
    */
    const every = RoleKey.options.flatMap((role) => hrefs(role));
    for (const href of new Set(every)) {
      const segments = href.replace(/^\//u, '').split('/');
      const group = `(${segments[0]})`;
      const dir = path.join('app', group, ...segments);
      expect(
        existsSync(path.join(dir, 'page.tsx')),
        `${href} has no app/${group}/${segments.join('/')}/page.tsx`,
      ).toBe(true);
    }
  });
});

/**
 * `canOffer()` — the same trimming, applied inside a screen's body.
 *
 * The Faculty overview is one component for a full examiner, a reviewer, a
 * grader and an analyst, and its "Create examination" button and its "Marking"
 * link are promises three of those four cannot keep. The live check that found
 * this: an analyst's `/examiner` page carried a correct two-item sidebar and
 * three links into screens the role has no predicate for.
 */
describe('canOffer', () => {
  it('offers a full examiner everything', () => {
    const examiner = profile(orgRole('examiner'));
    expect(canOffer(examiner, '/examiner/exams/new')).toBe(true);
    expect(canOffer(examiner, '/examiner/grading')).toBe(true);
  });

  it('withholds authoring and marking from an analyst', () => {
    const analyst = profile(orgRole('analyst'));
    expect(canOffer(analyst, '/examiner/results')).toBe(true);
    expect(canOffer(analyst, '/examiner/exams/new')).toBe(false);
    expect(canOffer(analyst, '/examiner/grading')).toBe(false);
    expect(canOffer(analyst, '/examiner/schedules')).toBe(false);
  });

  it('withholds cohort management from every partial Faculty role', () => {
    /*
      The same question asked from inside the screen's body. `CohortsScreen`
      renders the list for anyone who can read it and the CONTROLS only for the
      three roles the write policies name — `canOffer()` is what the sidebar
      uses, `hasAnyRole()` what the screen uses, and both have to agree or a
      role gets a menu item leading to a page with nothing on it.
    */
    for (const role of ['reviewer', 'grader', 'analyst'] as const) {
      expect(canOffer(profile(orgRole(role)), '/examiner/cohorts'), role).toBe(false);
    }
    expect(canOffer(profile(orgRole('examiner')), '/examiner/cohorts')).toBe(true);
  });

  it('offers a grader the deep marking screen under the queue it allows', () => {
    const grader = profile(orgRole('grader'));
    expect(canOffer(grader, '/examiner/grading')).toBe(true);
    expect(canOffer(grader, '/examiner/grading/abc-123')).toBe(true);
    expect(canOffer(grader, '/examiner/banks')).toBe(false);
  });

  it('stays out of the way outside the Faculty console', () => {
    /* It trims the one menu whose roles differ. It is not a second guard. */
    const analyst = profile(orgRole('analyst'));
    expect(canOffer(analyst, '/admin/audit')).toBe(true);
    expect(canOffer(analyst, '/invigilator')).toBe(true);
  });

  it('does not match a sibling route by prefix', () => {
    expect(canOffer(profile(orgRole('grader')), '/examiner/grading-reports')).toBe(false);
  });
});

describe('the highlighted menu item', () => {
  const lit = (pathname: string, role: RoleGrant['role_key']) =>
    navSectionsFor(profile(orgRole(role)))
      .flatMap((section) => section.items)
      .filter((item) => isCurrent(item, pathname))
      .map((item) => item.href);

  it('is only the longest match', () => {
    expect(lit('/examiner/exams/new', 'examiner')).toEqual(['/examiner/exams/new']);
    expect(lit('/examiner/exams', 'examiner')).toEqual(['/examiner/exams']);
    expect(lit('/examiner/exams/some-id', 'examiner')).toEqual(['/examiner/exams']);
    expect(lit('/examiner/banks/some-id/new', 'examiner')).toEqual(['/examiner/banks']);
  });

  it('lights a console home on its own page only', () => {
    expect(lit('/examiner', 'examiner')).toEqual(['/examiner']);
    expect(lit('/examiner/nowhere', 'examiner')).toEqual([]);
  });
});

describe('the authoring controls', () => {
  it('are offered to the roles the write policies admit', () => {
    const offered = RoleKey.options.filter((role) => canAuthor(profile(orgRole(role))));
    expect([...offered].sort()).toEqual(['examiner', 'org_admin', 'super_admin']);
  });
});
