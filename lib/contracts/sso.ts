import { z } from 'zod';
import { Uuid } from './primitives';
import { RoleKey, ScopeType } from './rbac';

/**
 * Single sign-on contracts (Pass 11, BUILD-SPEC §14).
 *
 * Everything an identity provider sends arrives through a redirect, which means
 * it arrives from a browser, which means it is attacker-controlled until proven
 * otherwise. These schemas are the first check — they say what SHAPE is
 * acceptable — and `lib/engine/sso` is the second, which says what CONTENT is.
 * Neither grants anything: the token's signature is verified in
 * `lib/services/sso` before any claim is read at all.
 */

/** A provider slug: protocol, colon, name. Stored on every identity row. */
export const SsoProviderSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(oidc|saml|ldap):[a-z0-9][a-z0-9_-]{1,48}$/,
    'must look like oidc:university',
  );
export type SsoProviderSlug = z.infer<typeof SsoProviderSlug>;

/** Query of GET /api/v1/auth/sso/start. */
export const SsoStartQuery = z.object({
  provider: SsoProviderSlug,
  /**
   * Where to land after login.
   *
   * Validated again by the engine's `safeRedirectTarget()` before it is used: a
   * relative path only, and never a protocol-relative `//host` one. An open
   * redirect on a login endpoint is how a phishing page borrows a real URL bar,
   * and a Zod `.startsWith('/')` alone would accept `//evil.test`.
   */
  redirectTo: z.string().max(512).optional(),
  /** Force a fresh authentication at the IdP, e.g. before a high-stakes exam. */
  prompt: z.enum(['login', 'select_account']).optional(),
});
export type SsoStartQuery = z.infer<typeof SsoStartQuery>;

/**
 * Query of GET /api/v1/auth/sso/callback.
 *
 * Deliberately permissive about shape and strict about meaning: an IdP that
 * refuses a login sends `error` and no `code`, and this endpoint has to be able
 * to read that and say so rather than rejecting the request as malformed.
 * `readCallbackParams()` in the engine decides which combination is usable.
 */
export const SsoCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(1000).optional(),
  iss: z.string().max(512).optional(),
});
export type SsoCallbackQuery = z.infer<typeof SsoCallbackQuery>;

/**
 * The login attempt, as it is held between the two requests.
 *
 * Kept in an httpOnly, SameSite=Lax cookie rather than in the database: it is
 * worthless after ten minutes, it belongs to one browser, and a table would mean
 * a write on every login button press plus a sweeper to clean up the ones nobody
 * came back from. The cookie is signed with the service-role key so a candidate
 * cannot mint their own `state` and skip the check it exists for.
 */
export const SsoLoginState = z.object({
  provider: SsoProviderSlug,
  state: z.string().min(16).max(128),
  nonce: z.string().min(16).max(128),
  codeVerifier: z.string().min(43).max(128),
  redirectTo: z.string().max(512),
  issuedAtMs: z.number().int().positive(),
});
export type SsoLoginState = z.infer<typeof SsoLoginState>;

/** The token endpoint's response, as much of it as this application reads. */
export const OidcTokenResponse = z.object({
  id_token: z.string().min(16),
  token_type: z.string().optional(),
  access_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
});
export type OidcTokenResponse = z.infer<typeof OidcTokenResponse>;

/** One JSON Web Key, as much of it as RS256 verification needs. */
export const Jwk = z.object({
  kty: z.string(),
  kid: z.string().optional(),
  alg: z.string().optional(),
  use: z.string().optional(),
  n: z.string().optional(),
  e: z.string().optional(),
  crv: z.string().optional(),
  x: z.string().optional(),
  y: z.string().optional(),
});
export type Jwk = z.infer<typeof Jwk>;

export const JwkSet = z.object({ keys: z.array(Jwk).min(1).max(20) });
export type JwkSet = z.infer<typeof JwkSet>;

/* ---------------------------------------------------------------------------
 * Role provisioning rules — the admin console's surface
 * ------------------------------------------------------------------------- */

/**
 * Body of PUT /api/v1/admin/sso/role-mappings.
 *
 * `scopeType` excludes `global` at the schema level, and `roleKey` excludes
 * `super_admin` — the same two refusals the engine makes and the table enforces
 * by constraint. Three layers for one rule, because the failure mode is that
 * whoever can edit a directory group owns the deployment.
 */
export const SetSsoRoleMappingInput = z
  .object({
    orgId: Uuid,
    provider: SsoProviderSlug,
    claim: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_.:/-]+$/)
      .default('groups'),
    claimValue: z.string().trim().min(1).max(255),
    roleKey: RoleKey.refine((key) => key !== 'super_admin', {
      message: 'super_admin is never granted from an identity-provider claim',
    }),
    scopeType: ScopeType.refine((scope) => scope !== 'global', {
      message: 'a claim mapping cannot grant a global role',
    }).default('org'),
    scopeId: Uuid.nullable().default(null),
    remove: z.boolean().default(false),
  })
  .strict();
export type SetSsoRoleMappingInput = z.infer<typeof SetSsoRoleMappingInput>;

/** Body of POST /api/v1/admin/users/:userId/roles — the explicit admin action. */
export const GrantUserRoleInput = z
  .object({
    roleKey: RoleKey,
    scopeType: ScopeType.default('org'),
    scopeId: Uuid.nullable().default(null),
    /** Recorded in the audit row: "who made this person an examiner, and why". */
    reason: z.string().trim().max(500).default(''),
    revoke: z.boolean().default(false),
  })
  .strict();
export type GrantUserRoleInput = z.infer<typeof GrantUserRoleInput>;

/* ---------------------------------------------------------------------------
 * Views
 * ------------------------------------------------------------------------- */

export interface SsoIdentityView {
  provider: string;
  subject: string;
  email: string | null;
  linkedAt: string;
  lastLoginAt: string | null;
  loginCount: number;
}

export interface SsoRoleMappingView {
  id: string;
  provider: string;
  claim: string;
  claimValue: string;
  roleKey: string;
  scopeType: string;
  scopeId: string | null;
  createdAt: string;
}

/** What `/api/v1/auth/sso/providers` offers the login page. No secrets. */
export interface SsoProviderView {
  slug: string;
  label: string;
  protocol: string;
}
