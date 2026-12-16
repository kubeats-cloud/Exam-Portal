import { describe, expect, it } from 'vitest';
import {
  AuditEventInput,
  AuditQueryInput,
  Email,
  LoginInput,
  Password,
  RelativePath,
  RoleGrant,
  RoleKey,
  ROUTE_GROUP_HOME,
  ROUTE_GROUP_ROLES,
  RouteGroup,
} from '../index';

describe('LoginInput', () => {
  it('accepts a valid credential pair and normalises the email', () => {
    const parsed = LoginInput.parse({ email: '  Admin@Demo.TEST ', password: 'DemoExam2026' });
    expect(parsed.email).toBe('admin@demo.test');
  });

  it('rejects a malformed email', () => {
    expect(LoginInput.safeParse({ email: 'nope', password: 'DemoExam2026' }).success).toBe(false);
  });

  it.each([
    ['too short', 'Ab1cdef'],
    ['no uppercase', 'demoexam2026'],
    ['no lowercase', 'DEMOEXAM2026'],
    ['no digit', 'DemoExamPass'],
  ])('rejects a weak password (%s)', (_label, password) => {
    expect(LoginInput.safeParse({ email: 'a@b.test', password }).success).toBe(false);
  });

  it('rejects an absolute redirect (open-redirect guard)', () => {
    const result = LoginInput.safeParse({
      email: 'a@b.test',
      password: 'DemoExam2026',
      redirectTo: 'https://evil.test/steal',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a protocol-relative redirect', () => {
    expect(RelativePath.safeParse('//evil.test').success).toBe(false);
  });

  it('accepts a rooted path', () => {
    expect(RelativePath.parse('/admin/audit?limit=20')).toBe('/admin/audit?limit=20');
  });
});

describe('primitives', () => {
  it('lowercases and trims emails', () => {
    expect(Email.parse('  A.B@Example.COM ')).toBe('a.b@example.com');
  });

  it('accepts a compliant password', () => {
    expect(Password.safeParse('DemoExam2026').success).toBe(true);
  });
});

describe('rbac contracts', () => {
  it('lists exactly the roles seeded by 0001_init.sql', () => {
    expect(RoleKey.options).toEqual([
      'super_admin',
      'org_admin',
      'examiner',
      'reviewer',
      'grader',
      'invigilator',
      'analyst',
      'student',
    ]);
  });

  it('maps every route group to roles and a home path', () => {
    for (const group of RouteGroup.options) {
      expect(ROUTE_GROUP_ROLES[group].length).toBeGreaterThan(0);
      expect(ROUTE_GROUP_HOME[group]).toBe(`/${group}`);
    }
  });

  it('only grants the student group to students', () => {
    expect(ROUTE_GROUP_ROLES.student).toEqual(['student']);
  });

  it('requires scope_id for a non-global grant to be explicit', () => {
    expect(RoleGrant.safeParse({ role_key: 'examiner', scope_type: 'org', scope_id: null }).success)
      .toBe(true);
    expect(RoleGrant.safeParse({ role_key: 'nope', scope_type: 'org', scope_id: null }).success)
      .toBe(false);
  });
});

describe('audit contracts', () => {
  it('accepts a known action', () => {
    const parsed = AuditEventInput.parse({ action: 'auth.login', entity: 'session' });
    expect(parsed.action).toBe('auth.login');
  });

  it('rejects an unknown action (closed vocabulary)', () => {
    expect(AuditEventInput.safeParse({ action: 'auth.sneak', entity: 'session' }).success).toBe(
      false,
    );
  });

  it('coerces and caps the query limit', () => {
    expect(AuditQueryInput.parse({}).limit).toBe(50);
    expect(AuditQueryInput.parse({ limit: '25' }).limit).toBe(25);
    expect(AuditQueryInput.safeParse({ limit: '5000' }).success).toBe(false);
  });
});
