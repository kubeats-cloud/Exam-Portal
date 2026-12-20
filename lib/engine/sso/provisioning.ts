import { fail, issue, ok, type Result } from '../result';
import {
  CLAIM_FORBIDDEN_ROLES,
  SAFE_DEFAULT_ROLE,
  type ProvisioningDecision,
  type SsoRoleMapping,
  type VerifiedIdentity,
} from './types';

/**
 * Just-in-time provisioning and role elevation — the decisions, purely.
 *
 * Two separate questions, deliberately answered by two functions:
 *
 *   `provisioningDecision()`  what roles does this login imply?
 *   `canElevateFromClaim()`   may a claim grant THIS role at all?
 *
 * The second exists because the answer must not depend on how the first is
 * configured. An administrator can write any mapping they like into
 * `sso_role_mappings`; this is what refuses the ones that would make the identity
 * provider the root of this system's trust.
 */

/**
 * The safe default for a first login: student, scoped to the provider's org.
 *
 * Not "the role their email domain suggests", not "the role the IdP sent" — a
 * student. Everything above that is either an explicit admin action or a claim
 * that has been verified AND mapped by an administrator in advance.
 *
 * It takes a NON-NULL org, because there is no such thing as a safe global
 * default. The first version fell back to `scopeType: 'global'` when a provider
 * had no organisation configured, and `provision_sso_identity()` then refused the
 * grant — correctly, since a global role is never claim-grantable — so the user
 * was created with no role at all and landed on `/no-access` with nothing to
 * explain it. Two layers disagreeing about the same rule is exactly the failure
 * this codebase keeps warning about; the layers now agree, and a provider without
 * an organisation cannot provision at all.
 */
export function defaultGrantFor(orgId: string): SsoRoleMapping {
  return {
    claim: '',
    claimValue: '',
    roleKey: SAFE_DEFAULT_ROLE,
    scopeType: 'org',
    scopeId: orgId,
  };
}

/**
 * May a verified group claim grant this role?
 *
 * The refusals are structural rather than configurable:
 *
 *   * `super_admin` is never claim-grantable. It is the role that can grant roles
 *     in every org, so sourcing it from a directory group would mean anybody who
 *     can edit that group can take over the deployment.
 *   * a GLOBAL scope is never claim-grantable. A directory group describes a
 *     person's standing in one institution; "global" in this system means every
 *     org on the deployment, which no IdP is in a position to assert.
 *   * a mapping must name the org it is for, so an elevation cannot quietly
 *     escape the tenant it was configured in.
 */
export function canElevateFromClaim(
  mapping: SsoRoleMapping,
  orgId: string | null,
): Result<SsoRoleMapping> {
  if (CLAIM_FORBIDDEN_ROLES.includes(mapping.roleKey)) {
    return fail(
      issue(
        'roleKey',
        'not_allowed',
        `"${mapping.roleKey}" cannot be granted by an identity-provider claim; it is an explicit administrator action`,
      ),
    );
  }

  if (mapping.scopeType === 'global') {
    return fail(
      issue(
        'scopeType',
        'not_allowed',
        'a claim cannot grant a global role: an institution directory speaks for one organisation, not for the deployment',
      ),
    );
  }

  if (mapping.scopeType === 'org') {
    if (orgId === null) {
      return fail(
        issue(
          'scopeId',
          'inconsistent',
          'this provider has no organisation configured, so an org-scoped role cannot be granted from a claim',
        ),
      );
    }
    if (mapping.scopeId !== null && mapping.scopeId !== orgId) {
      return fail(
        issue(
          'scopeId',
          'not_allowed',
          "the mapping grants a role in another organisation than the provider's",
        ),
      );
    }
  }

  if (mapping.scopeType !== 'org' && mapping.scopeId === null) {
    return fail(
      issue('scopeId', 'required', `a ${mapping.scopeType}-scoped grant must name its scope`),
    );
  }

  return ok({ ...mapping, scopeId: mapping.scopeType === 'org' ? orgId : mapping.scopeId });
}

/**
 * What this login provisions.
 *
 * `verified` is an explicit argument and not an assumption. Every caller has to
 * state that the token's signature, issuer, audience, nonce and expiry were all
 * checked — and if it says `false`, no claim is read at all and the decision is
 * the safe default alone. It would have been easy to let this function take
 * claims and trust them; the whole point of the pass is that nothing does.
 */
export function provisioningDecision(input: {
  identity: VerifiedIdentity;
  /** True only when the ID token passed `validateIdTokenClaims()` AND its signature. */
  verified: boolean;
  /** Mappings an administrator configured for this provider and org. */
  mappings: readonly SsoRoleMapping[];
  orgId: string | null;
  /** True when this user already exists and already holds roles. */
  existingRoles: readonly string[];
  /** Is elevation from claims switched on for this deployment? */
  claimElevationEnabled: boolean;
}): ProvisioningDecision {
  const { identity, verified, mappings, orgId, existingRoles, claimElevationEnabled } = input;

  const grants: SsoRoleMapping[] = [];
  const refused: ProvisioningDecision['refused'] = [];

  /**
   * The default is granted only to a user who holds NOTHING.
   *
   * Re-granting it on every login would be harmless but noisy; worse, it would
   * mean an administrator who deliberately removed a student role would find it
   * back the next morning, which makes the admin console a lie.
   */
  if (existingRoles.length === 0) {
    if (orgId === null) {
      /**
       * No organisation, no grant — and a REFUSAL rather than a silent nothing,
       * so the reason reaches the audit row and the server log. A provider
       * without an organisation is a misconfiguration, and the caller refuses the
       * login outright rather than creating an account that can do nothing.
       */
      refused.push({
        mapping: {
          claim: '',
          claimValue: '',
          roleKey: SAFE_DEFAULT_ROLE,
          scopeType: 'org',
          scopeId: null,
        },
        reason:
          'this identity provider has no organisation configured, so not even the default student role can be scoped',
      });
    } else {
      grants.push(defaultGrantFor(orgId));
    }
  }

  if (!verified) {
    // Nothing else is read. An unverified token provisions a student and stops.
    return { grants, refused, elevated: false };
  }

  if (!claimElevationEnabled) {
    for (const mapping of mappings) {
      refused.push({
        mapping,
        reason: 'claim-based role elevation is switched off for this deployment',
      });
    }
    return { grants, refused, elevated: false };
  }

  const held = new Set(existingRoles);
  const groups = new Set(identity.groups);
  let elevated = false;

  for (const mapping of mappings) {
    if (!groups.has(mapping.claimValue)) continue;

    const allowed = canElevateFromClaim(mapping, orgId);
    if (!allowed.ok) {
      refused.push({ mapping, reason: allowed.errors.map((e) => e.message).join('; ') });
      continue;
    }

    if (held.has(allowed.value.roleKey)) continue;

    grants.push(allowed.value);
    held.add(allowed.value.roleKey);
    if (allowed.value.roleKey !== SAFE_DEFAULT_ROLE) elevated = true;
  }

  return { grants, refused, elevated };
}

/**
 * Is this a safe place to send the browser after login?
 *
 * Relative paths only, and never a protocol-relative `//host` path, which a
 * browser reads as an absolute URL to somebody else's site. An open redirect on a
 * login endpoint is how a credible phishing page gets its URL bar.
 */
export function safeRedirectTarget(raw: string | null | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;

  const value = raw.trim();
  if (value.length === 0 || value.length > 512) return fallback;
  if (!value.startsWith('/')) return fallback;
  if (value.startsWith('//')) return fallback;
  // `/\evil.com` is read as a protocol-relative URL by some browsers.
  if (value.startsWith('/\\')) return fallback;

  return value;
}
