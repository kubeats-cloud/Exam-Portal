import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  readGroupClaim,
  toVerifiedIdentity,
  validateIdTokenClaims,
} from '../claims';
import type { ExpectedIdToken, IdTokenClaims } from '../types';

/**
 * The claim gate. Every case here is a token an unauthenticated party supplied,
 * so every ambiguity is a refusal — there is no forgiving path, unlike the
 * frozen-settings resolvers elsewhere in this engine.
 */

const NOW_MS = Date.parse('2026-05-01T10:00:00.000Z');
const NOW_SEC = Math.floor(NOW_MS / 1000);

const EXPECTED: ExpectedIdToken = {
  issuer: 'https://idp.university.test',
  clientId: 'exam-portal',
  nonce: 'n'.repeat(32),
  clockSkewSec: 60,
  maxAgeSec: 600,
};

function token(overrides: Partial<IdTokenClaims> = {}): Record<string, unknown> {
  return {
    iss: EXPECTED.issuer,
    sub: 'student-4411',
    aud: EXPECTED.clientId,
    exp: NOW_SEC + 300,
    iat: NOW_SEC - 10,
    nonce: EXPECTED.nonce,
    email: 'sita@university.test',
    email_verified: true,
    name: 'Sita Student',
    ...overrides,
  };
}

describe('validateIdTokenClaims · acceptance', () => {
  it('accepts a well-formed token for this application', () => {
    const result = validateIdTokenClaims(token(), EXPECTED, NOW_MS);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.sub).toBe('student-4411');
  });

  it('tolerates one trailing slash on either side of the issuer', () => {
    expect(validateIdTokenClaims(token({ iss: `${EXPECTED.issuer}/` }), EXPECTED, NOW_MS).ok).toBe(true);
    expect(
      validateIdTokenClaims(token(), { ...EXPECTED, issuer: `${EXPECTED.issuer}/` }, NOW_MS).ok,
    ).toBe(true);
  });

  it('accepts a token inside the clock-skew allowance at both ends', () => {
    // Expired 30 seconds ago, inside the 60-second skew.
    expect(validateIdTokenClaims(token({ exp: NOW_SEC - 30 }), EXPECTED, NOW_MS).ok).toBe(true);
    // Issued 30 seconds in the future, likewise.
    expect(validateIdTokenClaims(token({ iat: NOW_SEC + 30 }), EXPECTED, NOW_MS).ok).toBe(true);
  });

  it('accepts several audiences when azp names this application', () => {
    expect(
      validateIdTokenClaims(
        token({ aud: ['exam-portal', 'other-app'], azp: 'exam-portal' }),
        EXPECTED,
        NOW_MS,
      ).ok,
    ).toBe(true);
  });
});

describe('validateIdTokenClaims · refusal', () => {
  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a payload that is not an object', { __raw: 'x' } as never, /malformed/],
    ['no issuer', token({ iss: undefined as never }), /malformed: .*issuer/],
    ['a lookalike issuer', token({ iss: 'https://idp.university.test.evil.test' }), /issuer_mismatch/],
    ['an issuer that merely starts the same', token({ iss: 'https://idp.university.test/tenant-2' }), /issuer_mismatch/],
    ['a token for another application', token({ aud: 'some-other-app' }), /audience_mismatch/],
    ['an empty subject', token({ sub: '   ' }), /subject_missing/],
    ['no expiry', token({ exp: undefined as never }), /malformed: .*expiry/],
    ['no issued-at', token({ iat: undefined as never }), /malformed: .*issued-at/],
    ['no nonce at all', token({ nonce: undefined as never }), /nonce_mismatch/],
    ['a nonce from another login', token({ nonce: 'x'.repeat(32) }), /nonce_mismatch/],
    ['a token that expired beyond the skew', token({ exp: NOW_SEC - 61 }), /expired/],
    ['a token dated well in the future', token({ iat: NOW_SEC + 3600 }), /issued_in_future/],
    ['a token issued too long ago to start a session', token({ iat: NOW_SEC - 1200 }), /too_old/],
  ];

  for (const [name, claims, pattern] of refusals) {
    it(`refuses ${name}`, () => {
      const result = validateIdTokenClaims(claims, EXPECTED, NOW_MS);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors[0]?.message).toMatch(pattern);
    });
  }

  it('refuses a non-object payload outright', () => {
    for (const payload of [null, undefined, 'token', 42, []]) {
      const result = validateIdTokenClaims(payload, EXPECTED, NOW_MS);
      // An array is an object to JavaScript, so it reaches the claim checks and
      // fails on the issuer — either way it is refused.
      expect(result.ok).toBe(false);
    }
  });

  it('refuses several audiences when azp names somebody else', () => {
    const result = validateIdTokenClaims(
      token({ aud: ['exam-portal', 'other-app'], azp: 'other-app' }),
      EXPECTED,
      NOW_MS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/authorized_party_mismatch/);
  });

  it('refuses several audiences with no azp at all', () => {
    const result = validateIdTokenClaims(
      token({ aud: ['exam-portal', 'other-app'] }),
      EXPECTED,
      NOW_MS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/authorized_party_mismatch/);
  });

  it('refuses a token whose max age is exceeded even though it has not expired', () => {
    // exp is in the future, iat is old: a long-lived token replayed later.
    const result = validateIdTokenClaims(
      token({ iat: NOW_SEC - 5000, exp: NOW_SEC + 5000 }),
      EXPECTED,
      NOW_MS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/too_old/);
  });

  it('skips the max-age rule when it is switched off', () => {
    expect(
      validateIdTokenClaims(
        token({ iat: NOW_SEC - 5000, exp: NOW_SEC + 5000 }),
        { ...EXPECTED, maxAgeSec: 0 },
        NOW_MS,
      ).ok,
    ).toBe(true);
  });
});

describe('constantTimeEqual', () => {
  it('compares without an early return', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'ab')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(false);
  });
});

describe('readGroupClaim', () => {
  it('reads the three shapes an IdP uses for groups', () => {
    const base = token() as IdTokenClaims;
    expect(readGroupClaim({ ...base, groups: ['staff', 'examiners'] }, 'groups')).toEqual([
      'staff',
      'examiners',
    ]);
    expect(readGroupClaim({ ...base, groups: 'staff examiners' }, 'groups')).toEqual([
      'staff',
      'examiners',
    ]);
    expect(readGroupClaim({ ...base, groups: 'staff,examiners' }, 'groups')).toEqual([
      'staff',
      'examiners',
    ]);
  });

  it('drops non-strings and blanks rather than coercing them', () => {
    const base = token() as IdTokenClaims;
    expect(readGroupClaim({ ...base, groups: ['staff', 42, null, '  '] }, 'groups')).toEqual([
      'staff',
    ]);
  });

  it('returns nothing for a missing claim or an unconfigured claim name', () => {
    const base = token() as IdTokenClaims;
    expect(readGroupClaim(base, 'groups')).toEqual([]);
    expect(readGroupClaim({ ...base, groups: ['staff'] }, '')).toEqual([]);
    expect(readGroupClaim({ ...base, groups: { staff: true } }, 'groups')).toEqual([]);
  });
});

describe('toVerifiedIdentity', () => {
  const shared = {
    provider: 'oidc:university',
    protocol: 'oidc' as const,
    groupsClaim: 'groups',
    allowUnverifiedEmail: false,
  };

  it('takes the SUBJECT as the identity and normalises the email', () => {
    const identity = toVerifiedIdentity({
      ...shared,
      claims: token({ email: '  Sita@University.TEST ' }) as IdTokenClaims,
    });
    expect(identity.subject).toBe('student-4411');
    expect(identity.email).toBe('sita@university.test');
    expect(identity.emailVerified).toBe(true);
  });

  it('drops an UNVERIFIED email rather than guessing', () => {
    const identity = toVerifiedIdentity({
      ...shared,
      claims: token({ email_verified: false }) as IdTokenClaims,
    });
    expect(identity.email).toBeNull();
    expect(identity.emailVerified).toBe(false);
    // The subject still identifies the person; the address is a convenience.
    expect(identity.subject).toBe('student-4411');
  });

  it('keeps an unverified email only when the provider opted in', () => {
    const identity = toVerifiedIdentity({
      ...shared,
      allowUnverifiedEmail: true,
      claims: token({ email_verified: false }) as IdTokenClaims,
    });
    expect(identity.email).toBe('sita@university.test');
    expect(identity.emailVerified).toBe(false);
  });

  it('caps a name an IdP sent at a sane length', () => {
    const identity = toVerifiedIdentity({
      ...shared,
      claims: token({ name: 'x'.repeat(500) }) as IdTokenClaims,
    });
    expect(identity.fullName).toHaveLength(200);
  });
});
