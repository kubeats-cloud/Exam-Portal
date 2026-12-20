import { describe, expect, it } from 'vitest';
import {
  canElevateFromClaim,
  defaultGrantFor,
  provisioningDecision,
  safeRedirectTarget,
} from '../provisioning';
import {
  authorizationUrl,
  isValidCodeVerifier,
  loginStateIsFresh,
  pkceChallenge,
  readCallbackParams,
} from '../flow';
import type { SsoProviderConfig, SsoRoleMapping, VerifiedIdentity } from '../types';

const ORG = '2f1b0b2e-0000-4000-8000-00000000abcd';

const IDENTITY: VerifiedIdentity = {
  provider: 'oidc:university',
  protocol: 'oidc',
  subject: 'student-4411',
  email: 'sita@university.test',
  emailVerified: true,
  fullName: 'Sita Student',
  groups: ['staff', 'exam-officers'],
};

function mapping(overrides: Partial<SsoRoleMapping> = {}): SsoRoleMapping {
  return {
    claim: 'groups',
    claimValue: 'staff',
    roleKey: 'examiner',
    scopeType: 'org',
    scopeId: ORG,
    ...overrides,
  };
}

describe('defaultGrantFor', () => {
  it('is a student, scoped to the org, and nothing else', () => {
    expect(defaultGrantFor(ORG)).toEqual({
      claim: '',
      claimValue: '',
      roleKey: 'student',
      scopeType: 'org',
      scopeId: ORG,
    });
  });

  it('has no global form at all: a provider without an org cannot provision', () => {
    /**
     * `defaultGrantFor` takes a non-null org on purpose. A global student was the
     * first version's fallback, and `provision_sso_identity()` refused it —
     * leaving a user with no role, on `/no-access`, with nothing to explain it.
     */
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [],
      orgId: null,
      existingRoles: [],
      claimElevationEnabled: true,
    });

    expect(decision.grants).toEqual([]);
    expect(decision.refused).toHaveLength(1);
    expect(decision.refused[0]?.reason).toMatch(/no organisation configured/i);
  });
});

describe('canElevateFromClaim', () => {
  it('allows an org-scoped staff role', () => {
    const result = canElevateFromClaim(mapping(), ORG);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.scopeId).toBe(ORG);
  });

  it('NEVER lets a claim grant super_admin', () => {
    const result = canElevateFromClaim(mapping({ roleKey: 'super_admin' }), ORG);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toMatch(/explicit administrator action/i);
    }
  });

  it('NEVER lets a claim grant a global role', () => {
    const result = canElevateFromClaim(
      mapping({ roleKey: 'org_admin', scopeType: 'global', scopeId: null }),
      ORG,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/speaks for one organisation/i);
  });

  it('refuses a mapping that reaches into another organisation', () => {
    const other = '3f1b0b2e-0000-4000-8000-00000000dcba';
    const result = canElevateFromClaim(mapping({ scopeId: other }), ORG);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/another organisation/i);
  });

  it('refuses an org-scoped grant when the provider has no org configured', () => {
    expect(canElevateFromClaim(mapping(), null).ok).toBe(false);
  });

  it('requires a scope id for exam- and centre-scoped grants', () => {
    expect(canElevateFromClaim(mapping({ scopeType: 'exam', scopeId: null }), ORG).ok).toBe(false);
    expect(
      canElevateFromClaim(mapping({ scopeType: 'exam', scopeId: ORG }), ORG).ok,
    ).toBe(true);
  });
});

describe('provisioningDecision · the safe default', () => {
  it('grants student and nothing else to a brand-new user', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [],
      orgId: ORG,
      existingRoles: [],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([defaultGrantFor(ORG)]);
    expect(decision.elevated).toBe(false);
  });

  it('does NOT re-grant the default to a returning user', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
  });

  it('does not restore a role an administrator deliberately removed', () => {
    // The user holds `examiner` only: an admin took `student` away. Re-granting
    // it would make the admin console a lie.
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [],
      orgId: ORG,
      existingRoles: ['examiner'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
  });
});

describe('provisioningDecision · verification is not optional', () => {
  it('reads NO claim at all when the token was not verified', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: false,
      mappings: [mapping()],
      orgId: ORG,
      existingRoles: [],
      claimElevationEnabled: true,
    });
    // The student default, and not one word of the groups the token carried.
    expect(decision.grants).toEqual([defaultGrantFor(ORG)]);
    expect(decision.elevated).toBe(false);
    expect(decision.refused).toEqual([]);
  });

  it('grants nothing at all to an unverified returning user', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: false,
      mappings: [mapping()],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
  });
});

describe('provisioningDecision · elevation from a verified claim', () => {
  it('grants the mapped role when the group matches', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping()],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([mapping()]);
    expect(decision.elevated).toBe(true);
  });

  it('ignores a mapping whose group the token does not carry', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping({ claimValue: 'registrars' })],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
    expect(decision.refused).toEqual([]);
  });

  it('refuses every mapping when claim elevation is switched off, and says so', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping()],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: false,
    });
    expect(decision.grants).toEqual([]);
    expect(decision.elevated).toBe(false);
    expect(decision.refused[0]?.reason).toMatch(/switched off/i);
  });

  it('records a refused mapping rather than silently dropping it', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping({ roleKey: 'super_admin' })],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
    expect(decision.refused).toHaveLength(1);
    expect(decision.refused[0]?.reason).toMatch(/explicit administrator action/i);
  });

  it('does not grant a role the user already holds', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping()],
      orgId: ORG,
      existingRoles: ['student', 'examiner'],
      claimElevationEnabled: true,
    });
    expect(decision.grants).toEqual([]);
  });

  it('does not count the student default as an elevation', () => {
    const decision = provisioningDecision({
      identity: { ...IDENTITY, groups: ['students'] },
      verified: true,
      mappings: [mapping({ claimValue: 'students', roleKey: 'student' })],
      orgId: ORG,
      existingRoles: [],
      claimElevationEnabled: true,
    });
    expect(decision.elevated).toBe(false);
  });

  it('applies several matching mappings at once', () => {
    const decision = provisioningDecision({
      identity: IDENTITY,
      verified: true,
      mappings: [mapping(), mapping({ claimValue: 'exam-officers', roleKey: 'invigilator' })],
      orgId: ORG,
      existingRoles: ['student'],
      claimElevationEnabled: true,
    });
    expect(decision.grants.map((grant) => grant.roleKey).sort()).toEqual([
      'examiner',
      'invigilator',
    ]);
  });
});

describe('safeRedirectTarget', () => {
  it('accepts an ordinary in-app path', () => {
    expect(safeRedirectTarget('/student/results', '/student')).toBe('/student/results');
  });

  it('refuses anything that could leave this site', () => {
    const fallback = '/student';
    for (const hostile of [
      'https://evil.test/login',
      '//evil.test/login',
      '/\\evil.test',
      'javascript:alert(1)',
      'student',
      '',
      '   ',
      null,
      undefined,
      `/${'x'.repeat(600)}`,
    ]) {
      expect(safeRedirectTarget(hostile, fallback)).toBe(fallback);
    }
  });
});

/* ---------------------------------------------------------------------------
 * The flow's shapes
 * ------------------------------------------------------------------------- */

const PROVIDER: SsoProviderConfig = {
  slug: 'oidc:university',
  protocol: 'oidc',
  label: 'University login',
  issuer: 'https://idp.university.test',
  clientId: 'exam-portal',
  authorizationEndpoint: 'https://idp.university.test/authorize',
  tokenEndpoint: 'https://idp.university.test/token',
  jwksUri: 'https://idp.university.test/jwks',
  redirectUri: 'https://exams.university.test/api/v1/auth/sso/callback',
  scopes: ['profile', 'email'],
  groupsClaim: 'groups',
  orgId: ORG,
  clockSkewSec: 60,
  maxAgeSec: 600,
  allowUnverifiedEmail: false,
};

describe('isValidCodeVerifier', () => {
  it('accepts 43 to 128 unreserved characters', () => {
    expect(isValidCodeVerifier('a'.repeat(43))).toBe(true);
    expect(isValidCodeVerifier('a'.repeat(128))).toBe(true);
    expect(isValidCodeVerifier(`${'a'.repeat(40)}-._~`)).toBe(true);
  });

  it('refuses anything shorter, longer, or outside the set', () => {
    expect(isValidCodeVerifier('a'.repeat(42))).toBe(false);
    expect(isValidCodeVerifier('a'.repeat(129))).toBe(false);
    expect(isValidCodeVerifier(`${'a'.repeat(42)}/`)).toBe(false);
    expect(isValidCodeVerifier(`${'a'.repeat(42)}+`)).toBe(false);
  });
});

describe('pkceChallenge', () => {
  it('derives an S256 challenge and never offers plain', () => {
    const result = pkceChallenge('a'.repeat(43), (input) => `b64(${input.slice(0, 4)})`);
    expect(result).toEqual({ ok: true, value: { challenge: 'b64(aaaa)', method: 'S256' } });
  });

  it('refuses a verifier that is not RFC-shaped', () => {
    expect(pkceChallenge('short', () => 'x').ok).toBe(false);
  });
});

describe('authorizationUrl', () => {
  const request = {
    state: 's'.repeat(32),
    nonce: 'n'.repeat(32),
    challenge: 'c'.repeat(43),
    redirectUri: PROVIDER.redirectUri,
  };

  it('always asks for openid, whatever the provider was configured with', () => {
    const result = authorizationUrl({ ...PROVIDER, scopes: [] }, request);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const url = new URL(result.value);
      expect(url.searchParams.get('scope')).toBe('openid');
    }
  });

  it('builds a complete, correctly encoded request', () => {
    const result = authorizationUrl(PROVIDER, request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const url = new URL(result.value);
    expect(url.origin + url.pathname).toBe(PROVIDER.authorizationEndpoint);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'exam-portal',
      redirect_uri: PROVIDER.redirectUri,
      scope: 'openid profile email',
      state: request.state,
      nonce: request.nonce,
      code_challenge: request.challenge,
      code_challenge_method: 'S256',
    });
  });

  it('keeps an endpoint that already carries a query', () => {
    const result = authorizationUrl(
      { ...PROVIDER, authorizationEndpoint: 'https://idp.test/authorize?tenant=a' },
      request,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new URL(result.value).searchParams.get('tenant')).toBe('a');
      expect(result.value).toContain('?tenant=a&response_type=code');
    }
  });

  it('passes prompt and login_hint through only when asked', () => {
    const plain = authorizationUrl(PROVIDER, request);
    expect(plain.ok && plain.value).not.toMatch(/prompt=/);

    const forced = authorizationUrl(PROVIDER, {
      ...request,
      prompt: 'login',
      loginHint: 'sita@university.test',
    });
    expect(forced.ok).toBe(true);
    if (forced.ok) {
      const url = new URL(forced.value);
      expect(url.searchParams.get('prompt')).toBe('login');
      expect(url.searchParams.get('login_hint')).toBe('sita@university.test');
    }
  });

  it('refuses a short state or nonce, and a provider with no endpoint', () => {
    expect(authorizationUrl(PROVIDER, { ...request, state: 'short' }).ok).toBe(false);
    expect(authorizationUrl(PROVIDER, { ...request, nonce: 'short' }).ok).toBe(false);
    expect(authorizationUrl({ ...PROVIDER, authorizationEndpoint: '  ' }, request).ok).toBe(false);
  });
});

describe('readCallbackParams', () => {
  it('reads a successful callback', () => {
    expect(readCallbackParams({ code: ' abc ', state: ' xyz ' })).toEqual({
      ok: true,
      value: { code: 'abc', state: 'xyz' },
    });
  });

  it("surfaces the IdP's own error code, which a deployment needs to see", () => {
    const result = readCallbackParams({
      error: 'invalid_client',
      error_description: 'client authentication failed',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('invalid_client');
      expect(result.errors[0]?.message).toContain('client authentication failed');
    }
  });

  it('caps an attacker-influenced description', () => {
    const result = readCallbackParams({ error: 'x'.repeat(200), error_description: 'y'.repeat(900) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message.length).toBeLessThan(360);
  });

  it('refuses a callback with no code or no state', () => {
    expect(readCallbackParams({ state: 'xyz' }).ok).toBe(false);
    expect(readCallbackParams({ code: 'abc' }).ok).toBe(false);
    expect(readCallbackParams({ code: '  ', state: 'xyz' }).ok).toBe(false);
  });
});

describe('loginStateIsFresh', () => {
  const now = Date.parse('2026-05-01T10:00:00.000Z');

  it('accepts a login that started within the window', () => {
    expect(loginStateIsFresh(now - 1000, now)).toBe(true);
    expect(loginStateIsFresh(now - 9 * 60_000, now)).toBe(true);
    expect(loginStateIsFresh(now, now)).toBe(true);
  });

  it('refuses a stale one, a future one, and nonsense', () => {
    expect(loginStateIsFresh(now - 11 * 60_000, now)).toBe(false);
    expect(loginStateIsFresh(now + 1000, now)).toBe(false);
    expect(loginStateIsFresh(Number.NaN, now)).toBe(false);
  });
});
