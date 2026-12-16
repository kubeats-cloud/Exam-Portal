import { describe, expect, it } from 'vitest';
import type { RoleGrant, SessionProfile } from '@/lib/contracts';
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
