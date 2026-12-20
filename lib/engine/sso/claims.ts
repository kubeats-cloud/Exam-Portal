import { fail, issue, ok, type Result } from '../result';
import type {
  ExpectedIdToken,
  IdTokenClaims,
  IdTokenRefusal,
  SsoProtocol,
  VerifiedIdentity,
} from './types';

/**
 * ID-token claim validation — the gate every SSO login passes through.
 *
 * The SIGNATURE is verified by the service with `node:crypto` against the
 * provider's JWKS (the engine may not import a Node builtin, and a hand-rolled
 * RSA verifier would be a far worse idea than a hand-rolled hash). Everything
 * else about a token is decided here, purely, and tested at its edges.
 *
 * Order is deliberate. `malformed` first, because a token that is not a token
 * cannot have a meaningful issuer; then issuer, then audience, then the nonce,
 * then time. Each refusal names exactly one thing, so a deployment debugging an
 * IdP sees the first thing that is wrong rather than a generic failure.
 *
 * Nothing here is forgiving. Unlike the settings resolvers elsewhere in this
 * engine — which must read a frozen blob written years ago and must not throw —
 * this reads a token an unauthenticated party supplied, so every ambiguity is a
 * refusal.
 */

function refuse(reason: IdTokenRefusal, message: string) {
  return fail(issue('idToken', 'not_allowed', `${reason}: ${message}`));
}

function audienceList(aud: string | readonly string[]): string[] {
  return typeof aud === 'string' ? [aud] : [...aud];
}

export function validateIdTokenClaims(
  raw: unknown,
  expected: ExpectedIdToken,
  nowMs: number,
): Result<IdTokenClaims> {
  if (typeof raw !== 'object' || raw === null) {
    return refuse('malformed', 'the ID token payload is not an object');
  }

  const claims = raw as Record<string, unknown>;

  if (typeof claims.iss !== 'string' || claims.iss.length === 0) {
    return refuse('malformed', 'the ID token has no issuer');
  }
  if (typeof claims.sub !== 'string' || claims.sub.trim().length === 0) {
    return refuse('subject_missing', 'the ID token has no subject, so it identifies nobody');
  }
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
    return refuse('malformed', 'the ID token has no expiry');
  }
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) {
    return refuse('malformed', 'the ID token has no issued-at time');
  }

  const aud = claims.aud;
  if (typeof aud !== 'string' && !Array.isArray(aud)) {
    return refuse('malformed', 'the ID token has no audience');
  }

  /**
   * The issuer is compared EXACTLY.
   *
   * Not by prefix, not case-insensitively, not with a trailing slash trimmed from
   * one side only: the issuer is the name of the party whose signature we are
   * about to trust, and a loose comparison is how a lookalike issuer gets
   * accepted. The one normalisation is a single trailing slash, because OIDC
   * discovery documents are inconsistent about it and both forms name the same
   * party.
   */
  const normalise = (value: string) => value.replace(/\/+$/, '');
  if (normalise(claims.iss) !== normalise(expected.issuer)) {
    return refuse(
      'issuer_mismatch',
      `the token was issued by "${claims.iss}", not by "${expected.issuer}"`,
    );
  }

  const audiences = audienceList(aud as string | readonly string[]);
  if (!audiences.includes(expected.clientId)) {
    return refuse(
      'audience_mismatch',
      'the token was issued for a different application, so it is not ours to accept',
    );
  }

  /**
   * With several audiences, OIDC requires `azp` to name the one the token is for.
   * A token minted for another client that merely lists us is not ours.
   */
  if (audiences.length > 1) {
    if (typeof claims.azp !== 'string' || claims.azp !== expected.clientId) {
      return refuse(
        'authorized_party_mismatch',
        'the token names several audiences and its authorized party is not this application',
      );
    }
  }

  /**
   * The NONCE binds this token to the login this browser started.
   *
   * Without it, a token obtained elsewhere for the same user and the same client
   * can be replayed into somebody else's session. Required, always — there is no
   * configuration that turns it off.
   */
  if (typeof claims.nonce !== 'string' || claims.nonce.length === 0) {
    return refuse('nonce_mismatch', 'the token carries no nonce, so it cannot be bound to this login');
  }
  if (!constantTimeEqual(claims.nonce, expected.nonce)) {
    return refuse('nonce_mismatch', 'the token belongs to a different login attempt');
  }

  const nowSec = Math.floor(nowMs / 1000);
  const skew = Math.max(0, Math.floor(expected.clockSkewSec));

  if (claims.exp + skew <= nowSec) {
    return refuse('expired', 'the token has expired');
  }
  if (claims.iat - skew > nowSec) {
    return refuse('issued_in_future', "the token is dated in the future, so one of the clocks is wrong");
  }
  if (expected.maxAgeSec > 0 && nowSec - claims.iat > expected.maxAgeSec + skew) {
    return refuse('too_old', 'the token was issued too long ago to start a session with');
  }

  return ok(claims as IdTokenClaims);
}

/** Comparison without an early return, for values an attacker chooses. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

/** Reads a group claim, which IdPs spell as a list, a string, or a space-separated string. */
export function readGroupClaim(claims: IdTokenClaims, claimName: string): string[] {
  if (claimName.trim().length === 0) return [];
  const raw = claims[claimName];

  if (Array.isArray(raw)) {
    return raw
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }

  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }

  return [];
}

/**
 * The verified identity, from claims that have already passed the gate.
 *
 * `email` is null rather than guessed when the IdP did not assert that it is
 * verified and the provider has not opted into trusting it: an unverified address
 * is a self-declared one, and this application uses the address to match a portal
 * account to a human. The SUBJECT is what identifies the person; the address is a
 * convenience.
 */
export function toVerifiedIdentity(input: {
  claims: IdTokenClaims;
  provider: string;
  protocol: SsoProtocol;
  groupsClaim: string;
  allowUnverifiedEmail: boolean;
}): VerifiedIdentity {
  const { claims, provider, protocol, groupsClaim, allowUnverifiedEmail } = input;

  const emailVerified = claims.email_verified === true;
  const rawEmail = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const usable = rawEmail.length > 0 && (emailVerified || allowUnverifiedEmail);

  return {
    provider,
    protocol,
    subject: claims.sub.trim(),
    email: usable ? rawEmail : null,
    emailVerified,
    fullName: typeof claims.name === 'string' ? claims.name.trim().slice(0, 200) : '',
    groups: readGroupClaim(claims, groupsClaim),
  };
}
