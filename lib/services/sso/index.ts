import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  authorizationUrl,
  isOk,
  loginStateIsFresh,
  pkceChallenge,
  provisioningDecision,
  readCallbackParams,
  safeRedirectTarget,
  toVerifiedIdentity,
  validateIdTokenClaims,
  type IdTokenClaims,
  type SsoRoleMapping,
  type VerifiedIdentity,
} from '@/lib/engine';
import {
  OidcTokenResponse,
  SsoCallbackQuery,
  SsoStartQuery,
  type SsoLoginState,
} from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import { publicOrigin } from '@/lib/services/http';
import { homeFor } from '@/lib/auth/roles';
import type { Database } from '@/lib/db/types';
import {
  claimElevationEnabled,
  loadProvider,
  redirectUriFor,
  type LoadedProvider,
} from './providers';
import {
  randomToken,
  readLoginState,
  sha256Base64Url,
  signLoginState,
  verifyIdTokenSignature,
} from './crypto';

type Fail = { error: string; status: number; details?: unknown };

/**
 * Institutional single sign-on — the orchestration (Pass 11, BUILD-SPEC §14).
 *
 * Two requests make a login:
 *
 *   `beginSsoLogin()`     mint state + nonce + PKCE verifier, stash them in a
 *                         signed cookie, and send the browser to the IdP.
 *   `completeSsoLogin()`  read the cookie, exchange the code, VERIFY the token,
 *                         map or provision the user, mint a portal session.
 *
 * ## The order of verification, and why every step is there
 *
 *   1. the `state` cookie exists and its MAC checks out  → this callback belongs
 *      to a login this browser started (CSRF)
 *   2. the `state` parameter equals the one in the cookie → same, from the IdP's
 *      side
 *   3. the attempt is fresh                               → a `state` left in a
 *      shared machine's history is useless
 *   4. the code is exchanged WITH the PKCE verifier        → an intercepted code
 *      cannot be redeemed by anyone else
 *   5. the ID token's SIGNATURE is checked against the JWKS → the token is the
 *      IdP's
 *   6. issuer, audience, nonce and expiry are checked      → it is OUR token,
 *      for THIS login, and current
 *   7. only then is a claim read at all
 *
 * Skip any one of them and a group claim becomes a self-service staff account.
 */

/* ---------------------------------------------------------------------------
 * Step 1 — begin
 * ------------------------------------------------------------------------- */

export const SSO_STATE_COOKIE = 'exam-sso-state';

export interface SsoRedirect {
  authorizationUrl: string;
  cookie: { name: string; value: string; maxAgeSec: number };
}

export function beginSsoLogin(
  request: Request,
  rawQuery: unknown,
): { redirect: SsoRedirect } | Fail {
  const parsed = SsoStartQuery.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const provider = loadProvider(parsed.data.provider);
  if (!provider) {
    return { error: 'That institutional login is not configured', status: 404 };
  }

  const origin = publicOrigin(request);
  const redirectUri = redirectUriFor(origin);

  const state = randomToken(32);
  const nonce = randomToken(32);
  const codeVerifier = randomToken(48);

  const challenge = pkceChallenge(codeVerifier, sha256Base64Url);
  if (!isOk(challenge)) {
    return { error: 'Could not start the login', status: 500 };
  }

  const url = authorizationUrl(
    { ...provider, redirectUri },
    {
      state,
      nonce,
      challenge: challenge.value.challenge,
      redirectUri,
      ...(parsed.data.prompt ? { prompt: parsed.data.prompt } : {}),
    },
  );
  if (!isOk(url)) {
    return { error: url.errors.map((e) => e.message).join('; '), status: 500 };
  }

  const loginState: SsoLoginState = {
    provider: provider.slug,
    state,
    nonce,
    codeVerifier,
    // Validated AGAIN on the way out, by the engine, before it is used.
    redirectTo: safeRedirectTarget(parsed.data.redirectTo, ''),
    issuedAtMs: Date.now(),
  };

  return {
    redirect: {
      authorizationUrl: url.value,
      cookie: {
        name: SSO_STATE_COOKIE,
        value: signLoginState(loginState),
        maxAgeSec: 600,
      },
    },
  };
}

/* ---------------------------------------------------------------------------
 * Step 2 — the callback
 * ------------------------------------------------------------------------- */

export interface SsoLoginResult {
  userId: string;
  email: string | null;
  provider: string;
  firstLogin: boolean;
  elevated: boolean;
  redirectTo: string;
  granted: Array<{ roleKey: string; scopeType: string; scopeId: string | null }>;
  refused: Array<{ roleKey?: string; reason: string }>;
}

async function exchangeCode(
  provider: LoadedProvider,
  params: { code: string; codeVerifier: string; redirectUri: string },
): Promise<Result<string>> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: provider.clientId,
    code_verifier: params.codeVerifier,
  });

  let response: Response;
  try {
    response = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        /**
         * Client authentication by HTTP Basic, which every OIDC provider
         * supports and which keeps the secret out of the request BODY — bodies
         * end up in proxy logs far more often than Authorization headers do.
         */
        authorization: `Basic ${Buffer.from(
          `${encodeURIComponent(provider.clientId)}:${encodeURIComponent(provider.clientSecret)}`,
        ).toString('base64')}`,
      },
      body: body.toString(),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
  } catch (cause) {
    return failResult(
      `the identity provider could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const payload: unknown = await response.json().catch(() => ({}));

  if (!response.ok) {
    const described =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? String((payload as { error: unknown }).error).slice(0, 80)
        : String(response.status);
    return failResult(`the identity provider refused the token exchange (${described})`);
  }

  const parsed = OidcTokenResponse.safeParse(payload);
  if (!parsed.success) {
    return failResult('the identity provider returned no ID token');
  }

  return okResult(parsed.data.id_token);
}

/** A tiny local Result, so this module does not re-export the engine's helpers. */
type Result<T> = { ok: true; value: T } | { ok: false; message: string };
const okResult = <T>(value: T): Result<T> => ({ ok: true, value });
const failResult = <T>(message: string): Result<T> => ({ ok: false, message });

/**
 * The whole callback.
 *
 * Returns the user and where to send them; the ROUTE mints the session cookie,
 * because that needs the request's own cookie jar.
 */
export async function completeSsoLogin(params: {
  request: Request;
  query: unknown;
  stateCookie: string | undefined;
  /** Mints the portal session once the identity is established. */
  establishSession: (userId: string, email: string) => Promise<boolean>;
}): Promise<{ result: SsoLoginResult } | Fail> {
  const parsedQuery = SsoCallbackQuery.safeParse(params.query);
  if (!parsedQuery.success) {
    return { error: 'That login response could not be read', status: 400 };
  }

  const callback = readCallbackParams(parsedQuery.data);
  if (!isOk(callback)) {
    return { error: callback.errors.map((e) => e.message).join('; '), status: 400 };
  }

  const stored = readLoginState(params.stateCookie);
  if (!isOk(stored)) {
    return { error: stored.errors.map((e) => e.message).join('; '), status: 400 };
  }
  const loginState = stored.value;

  /**
   * The state parameter must equal the one in the cookie.
   *
   * The cookie proves the login started in this browser; this proves the IdP sent
   * us back to the login that started. Both are needed: a signed cookie alone
   * would be satisfied by any callback, and a state parameter alone can be
   * supplied by an attacker who got the browser to follow a link.
   */
  if (callback.value.state !== loginState.state) {
    return { error: 'This login response does not match the login that started', status: 400 };
  }

  if (!loginStateIsFresh(loginState.issuedAtMs, Date.now())) {
    return { error: 'This login took too long. Please sign in again.', status: 400 };
  }

  const provider = loadProvider(loginState.provider);
  if (!provider) {
    return { error: 'That institutional login is no longer configured', status: 404 };
  }

  const redirectUri = redirectUriFor(publicOrigin(params.request));

  const exchanged = await exchangeCode(provider, {
    code: callback.value.code,
    codeVerifier: loginState.codeVerifier,
    redirectUri,
  });
  if (!exchanged.ok) return { error: exchanged.message, status: 502 };

  // 1. The SIGNATURE. Nothing in the token means anything before this.
  const verified = await verifyIdTokenSignature(exchanged.value, provider.jwksUri);
  if (!isOk(verified)) {
    return { error: verified.errors.map((e) => e.message).join('; '), status: 401 };
  }

  // 2. The CLAIMS: issuer, audience, nonce, expiry, max age.
  const claims = validateIdTokenClaims(
    verified.value,
    {
      issuer: provider.issuer,
      clientId: provider.clientId,
      nonce: loginState.nonce,
      clockSkewSec: provider.clockSkewSec,
      maxAgeSec: provider.maxAgeSec,
    },
    Date.now(),
  );
  if (!isOk(claims)) {
    return { error: claims.errors.map((e) => e.message).join('; '), status: 401 };
  }

  const identity = toVerifiedIdentity({
    claims: claims.value,
    provider: provider.slug,
    protocol: provider.protocol,
    groupsClaim: provider.groupsClaim,
    allowUnverifiedEmail: provider.allowUnverifiedEmail,
  });

  return linkAndProvision({
    provider,
    identity,
    claims: claims.value,
    redirectTo: loginState.redirectTo,
    establishSession: params.establishSession,
  });
}

/* ---------------------------------------------------------------------------
 * Mapping, provisioning, session
 * ------------------------------------------------------------------------- */

/** The slug cache: an org's id never changes, so one lookup per process is enough. */
const orgIdBySlug = new Map<string, string>();

async function resolveProviderOrg(
  service: SupabaseClient<Database>,
  provider: LoadedProvider,
): Promise<string | null> {
  if (provider.orgId) return provider.orgId;
  if (!provider.orgSlug) return null;

  const cached = orgIdBySlug.get(provider.orgSlug);
  if (cached) return cached;

  const { data } = await service
    .from('orgs')
    .select('id')
    .eq('slug', provider.orgSlug)
    .maybeSingle();

  if (!data?.id) return null;

  orgIdBySlug.set(provider.orgSlug, data.id);
  return data.id;
}

/**
 * Everything after the token is proved: find the user or make one, decide the
 * roles, write them, and sign the person in.
 *
 * Split out of `completeSsoLogin()` so that a future SAML or LDAP adapter calls
 * exactly this — the identity-mapping layer is protocol-agnostic by construction
 * rather than by intention.
 */
export async function linkAndProvision(params: {
  provider: LoadedProvider;
  identity: VerifiedIdentity;
  claims: IdTokenClaims;
  redirectTo: string;
  establishSession: (userId: string, email: string) => Promise<boolean>;
}): Promise<{ result: SsoLoginResult } | Fail> {
  const { provider, identity, claims } = params;

  const service = createServiceRoleClient(
    'an SSO login has no session yet: the identity must be mapped and the user provisioned before one exists',
  );

  /**
   * Which organisation do this provider's people belong to?
   *
   * `ORG_ID` when a deployment knows the UUID, otherwise `ORG_SLUG` resolved
   * here. One of them is REQUIRED: every role in this system is org-scoped, so a
   * provider with no organisation cannot grant even the default student role —
   * and a user created without one lands on `/no-access` with nothing to explain
   * it, which is how the end-to-end run found this. Refusing the login names the
   * missing configuration instead.
   */
  const orgId = await resolveProviderOrg(service, provider);

  if (orgId === null) {
    console.error(
      `[sso] provider "${provider.slug}" has no organisation configured: set SSO_<NAME>_ORG_ID or SSO_<NAME>_ORG_SLUG`,
    );
    return {
      error:
        'This institutional login is not fully configured: it has no organisation. Tell your administrator.',
      status: 503,
    };
  }

  // --- who is this? --------------------------------------------------------
  const { data: existing, error: lookupError } = await service.rpc('sso_user_for_subject', {
    p_provider: identity.provider,
    p_subject: identity.subject,
  });

  if (lookupError) {
    console.error('[sso] subject lookup failed', lookupError.message);
    return { error: 'Could not complete the institutional login', status: 500 };
  }

  const found = (existing ?? {}) as {
    found?: boolean;
    userId?: string;
    status?: string;
    roles?: string[];
  };

  let userId = found.found ? (found.userId as string) : null;
  let existingRoles = found.found ? (found.roles ?? []) : [];

  if (found.found && found.status && found.status !== 'active') {
    return { error: 'This account is not active', status: 403 };
  }

  /**
   * An existing portal user with the same verified email, not yet linked.
   *
   * This is the migration case: a university that ran email+password logins and
   * is switching to SSO. Matching on a VERIFIED address links the two rather than
   * creating a second account holding none of the person's exam history.
   *
   * It is deliberately narrow — the address must be verified by the IdP — because
   * matching on an unverified address would let anyone who can claim an address
   * at the IdP take over the portal account that uses it.
   */
  if (userId === null && identity.email !== null && identity.emailVerified) {
    const { data: users } = await service.auth.admin.listUsers({ page: 1, perPage: 200 });
    const match = users?.users.find(
      (user) => (user.email ?? '').toLowerCase() === identity.email,
    );
    if (match) {
      userId = match.id;
      const { data: roles } = await service
        .from('user_roles')
        .select('role_key')
        .eq('user_id', match.id);
      existingRoles = (roles ?? []).map((row) => row.role_key);
    }
  }

  // --- or provision one ----------------------------------------------------
  let createdEmail = identity.email;

  if (userId === null) {
    /**
     * A placeholder address when the IdP gave none.
     *
     * Supabase Auth requires one, and it must not be guessable or routable: a
     * real-looking address would be a mailbox somebody else might own. The
     * subject is hashed into a local part under `.invalid`, the reserved TLD that
     * can never resolve.
     */
    createdEmail =
      identity.email ??
      `sso-${Buffer.from(`${identity.provider}:${identity.subject}`)
        .toString('base64url')
        .slice(0, 32)
        .toLowerCase()}@sso.invalid`;

    const { data: created, error: createError } = await service.auth.admin.createUser({
      email: createdEmail,
      /**
       * Confirmed because the IDENTITY PROVIDER confirmed it, and only then.
       * An unverified address creates an unconfirmed user who cannot be emailed
       * a result until somebody sorts it out — which is the honest state.
       */
      email_confirm: identity.emailVerified,
      user_metadata: {
        full_name: identity.fullName,
        org_id: orgId,
        sso_provider: identity.provider,
      },
    });

    if (createError || !created?.user) {
      console.error('[sso] user creation failed', createError?.message);
      return { error: 'Could not create an account for this institutional login', status: 500 };
    }

    userId = created.user.id;
    existingRoles = [];
  }

  // --- what roles? ---------------------------------------------------------
  let mappings: SsoRoleMapping[] = [];
  {
    const { data: rows } = await service.rpc('sso_role_mappings_for', {
      p_org_id: orgId,
      p_provider: identity.provider,
    });

    mappings = (rows ?? []).map((row) => ({
      claim: row.claim,
      claimValue: row.claim_value,
      roleKey: row.role_key,
      scopeType: row.scope_type as SsoRoleMapping['scopeType'],
      scopeId: row.scope_id,
    }));
  }

  const decision = provisioningDecision({
    identity,
    /**
     * TRUE here, and only here, because this function is reached only after the
     * signature and every claim check have passed. The engine takes it as an
     * argument rather than assuming it precisely so that this line has to be
     * written on purpose.
     */
    verified: true,
    mappings,
    orgId,
    existingRoles,
    claimElevationEnabled: claimElevationEnabled(),
  });

  // --- write it, in one transaction ----------------------------------------
  const { data: provisioned, error: provisionError } = await service.rpc(
    'provision_sso_identity',
    {
      p_user_id: userId,
      p_provider: identity.provider,
      p_subject: identity.subject,
      ...(identity.email ? { p_email: identity.email } : {}),
      p_org_id: orgId,
      p_claims: {
        email_verified: identity.emailVerified,
        name: identity.fullName,
        groups: identity.groups,
        iss: claims.iss,
      } as never,
      p_grants: decision.grants.map((grant) => ({
        roleKey: grant.roleKey,
        scopeType: grant.scopeType,
        scopeId: grant.scopeId,
        claim: grant.claim,
        claimValue: grant.claimValue,
      })) as never,
    },
  );

  if (provisionError) {
    // 23505 is the "already linked to another portal user" refusal, which is a
    // conflict for a human to resolve rather than a server fault.
    const status = provisionError.code === '23505' ? 409 : 500;
    return { error: provisionError.message, status };
  }

  const outcome = (provisioned ?? {}) as {
    firstLogin?: boolean;
    granted?: Array<{ roleKey: string; scopeType: string; scopeId: string | null }>;
    refused?: Array<{ roleKey?: string; reason: string }>;
  };

  // --- sign them in --------------------------------------------------------
  const signedIn = await params.establishSession(userId, createdEmail ?? '');
  if (!signedIn) {
    return { error: 'Signed in with the institution but the portal session failed', status: 500 };
  }

  /**
   * Where to go next, decided from the roles the user now HOLDS.
   *
   * Re-read rather than inferred from `granted`: a returning examiner is granted
   * nothing on this login and must still land on the examiner console.
   */
  const { data: rolesNow } = await service
    .from('user_roles')
    .select('role_key, scope_type, scope_id')
    .eq('user_id', userId);

  const home = homeFor({
    roles: (rolesNow ?? []).map((row) => ({
      role_key: row.role_key as never,
      scope_type: row.scope_type as never,
      scope_id: row.scope_id,
    })),
  });

  return {
    result: {
      userId,
      email: identity.email,
      provider: identity.provider,
      firstLogin: outcome.firstLogin ?? false,
      elevated: decision.elevated,
      redirectTo: safeRedirectTarget(params.redirectTo, home),
      granted: outcome.granted ?? [],
      refused: [
        ...(outcome.refused ?? []),
        ...decision.refused.map((entry) => ({
          roleKey: entry.mapping.roleKey,
          reason: entry.reason,
        })),
      ],
    },
  };
}

/**
 * Mints a portal session for a user the SSO flow has established.
 *
 * Supabase Auth has no "sign in as this user id" call, so the supported bridge is
 * used: generate a one-time link with the admin API and verify its token hash on
 * the server, which sets the session cookies through the request-scoped client.
 * The link is never emailed and never leaves this process.
 *
 * This is the one place where the application creates a session without a
 * password, and it is reachable only from the callback, after the token has been
 * verified.
 */
export async function establishSupabaseSession(
  supabase: SupabaseClient<Database>,
  email: string,
): Promise<boolean> {
  if (email.trim().length === 0) return false;

  const service = createServiceRoleClient(
    'minting a portal session for a verified SSO identity requires the admin API; the link is never sent anywhere',
  );

  const { data, error } = await service.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });

  if (error || !data?.properties?.hashed_token) {
    console.error('[sso] could not mint a session link', error?.message);
    return false;
  }

  const { error: verifyError } = await supabase.auth.verifyOtp({
    token_hash: data.properties.hashed_token,
    type: 'email',
  });

  if (verifyError) {
    console.error('[sso] could not establish the session', verifyError.message);
    return false;
  }

  return true;
}

/* ---------------------------------------------------------------------------
 * The admin surface
 * ------------------------------------------------------------------------- */

export async function setSsoRoleMapping(
  supabase: SupabaseClient<Database>,
  input: {
    orgId: string;
    provider: string;
    claim: string;
    claimValue: string;
    roleKey: string;
    scopeType: string;
    scopeId: string | null;
    remove: boolean;
  },
): Promise<{ result: { id: string | null; removed: boolean } } | Fail> {
  const { data, error } = await supabase.rpc('set_sso_role_mapping', {
    p_org_id: input.orgId,
    p_provider: input.provider,
    p_claim: input.claim,
    p_claim_value: input.claimValue,
    p_role_key: input.roleKey,
    p_scope_type: input.scopeType,
    ...(input.scopeId ? { p_scope_id: input.scopeId } : {}),
    p_remove: input.remove,
  });

  if (error) {
    return { error: error.message, status: error.code === '42501' ? 403 : 400 };
  }

  const row = (data ?? {}) as { id?: string | null; removed?: boolean };
  return { result: { id: row.id ?? null, removed: row.removed ?? false } };
}

export async function changeUserRole(
  supabase: SupabaseClient<Database>,
  params: {
    userId: string;
    roleKey: string;
    scopeType: string;
    scopeId: string | null;
    reason: string;
    revoke: boolean;
  },
): Promise<{ result: Record<string, unknown> } | Fail> {
  const { data, error } = await supabase.rpc(
    params.revoke ? 'revoke_user_role' : 'grant_user_role',
    {
      p_user_id: params.userId,
      p_role_key: params.roleKey,
      p_scope_type: params.scopeType,
      ...(params.scopeId ? { p_scope_id: params.scopeId } : {}),
      p_reason: params.reason,
    },
  );

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  return { result: (data ?? {}) as Record<string, unknown> };
}

export { claimElevationEnabled, loadProvider, providerViews, redirectUriFor } from './providers';
