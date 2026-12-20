/**
 * Institutional single sign-on (Pass 11, BUILD-SPEC §14: "SSO (OIDC/SAML; final
 * IdP wiring at deploy)").
 *
 * OIDC authorization-code flow with PKCE is the path built and tested here. SAML
 * and LDAP are adapters *behind the same identity-mapping layer*: whatever the
 * protocol, an adapter's job is to end up with a verified `(provider, subject)`
 * pair plus a set of claims, and everything downstream of that — the mapping to a
 * portal user, the just-in-time provisioning, the role decision — is this
 * module's and is protocol-agnostic. That is the whole reason the mapping layer
 * is separate from the flow.
 *
 * ## The rule this module exists to enforce
 *
 * **No claim from an identity provider grants authority until the server has
 * verified the token it arrived in.** A claim is a string in a JSON document that
 * a browser handed us; it becomes evidence only after the signature, issuer,
 * audience, nonce and expiry have all been checked against what we expected. So:
 *
 *   * `validateIdTokenClaims()` is the gate, and it fails CLOSED on anything it
 *     cannot verify;
 *   * `resolveProvisionedRoles()` will not return a staff role unless it is
 *     handed claims that have already passed that gate — it takes
 *     `verified: true` as an explicit argument rather than assuming it;
 *   * the safe default is `student`, always, for a first login.
 */

export type SsoProtocol = 'oidc' | 'saml' | 'ldap';

/** The claims this application reads. Everything else is ignored by design. */
export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string | readonly string[];
  exp: number;
  iat: number;
  nonce?: string | undefined;
  azp?: string | undefined;
  email?: string | undefined;
  email_verified?: boolean | undefined;
  name?: string | undefined;
  /** The group/role claim, whose NAME is configured per provider. */
  [claim: string]: unknown;
}

export interface ExpectedIdToken {
  issuer: string;
  clientId: string;
  /** The nonce this application generated for this login. */
  nonce: string;
  /** Tolerance for clock skew between us and the IdP, in seconds. */
  clockSkewSec: number;
  /** Refuse a token older than this even if `exp` is generous. */
  maxAgeSec: number;
}

export type IdTokenRefusal =
  | 'malformed'
  | 'issuer_mismatch'
  | 'audience_mismatch'
  | 'authorized_party_mismatch'
  | 'nonce_mismatch'
  | 'expired'
  | 'issued_in_future'
  | 'too_old'
  | 'subject_missing';

export interface VerifiedIdentity {
  provider: string;
  protocol: SsoProtocol;
  /** The IdP's stable identifier for this person. Never an email. */
  subject: string;
  email: string | null;
  emailVerified: boolean;
  fullName: string;
  /** The raw group values the (verified) token carried. */
  groups: string[];
}

/**
 * One provider, as configured for a deployment.
 *
 * Secrets (the client secret) are NOT part of this shape: they are read from the
 * environment by the service and never stored in the database, so a database dump
 * cannot impersonate the application to the IdP.
 */
export interface SsoProviderConfig {
  /** Stable slug stored on every `sso_identities` row, e.g. `oidc:university`. */
  slug: string;
  protocol: SsoProtocol;
  label: string;
  issuer: string;
  clientId: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  /** Where the IdP sends the browser back. Must match what is registered. */
  redirectUri: string;
  scopes: string[];
  /** Which claim carries group membership, if any. */
  groupsClaim: string;
  /** The org new users are provisioned into. */
  orgId: string | null;
  clockSkewSec: number;
  maxAgeSec: number;
  /**
   * Whether an unverified email may be used at all.
   *
   * Off by default: an IdP that does not assert `email_verified` has not told us
   * the address belongs to this person, and an address is how a human later
   * matches a portal account to a student record.
   */
  allowUnverifiedEmail: boolean;
}

/** `sso_role_mappings` — a verified group value that grants a role. */
export interface SsoRoleMapping {
  claim: string;
  claimValue: string;
  roleKey: string;
  scopeType: 'global' | 'org' | 'exam' | 'centre';
  scopeId: string | null;
}

export interface ProvisioningDecision {
  /** Roles to grant. Always contains the safe default for a first login. */
  grants: SsoRoleMapping[];
  /** Mappings that matched but were refused, with the reason. */
  refused: Array<{ mapping: SsoRoleMapping; reason: string }>;
  /** True when a staff role was granted from a verified claim. */
  elevated: boolean;
}

/** The safe default. A first login is a student and nothing else. */
export const SAFE_DEFAULT_ROLE = 'student';

/**
 * Roles a group claim may NEVER grant, however it is configured.
 *
 * `super_admin` is the only role that can grant roles across orgs, so handing it
 * out on the strength of a directory group would make the directory the root of
 * this system's trust. It is an explicit, audited admin action or nothing.
 */
export const CLAIM_FORBIDDEN_ROLES: readonly string[] = ['super_admin'];
