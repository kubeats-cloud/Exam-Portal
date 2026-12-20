import 'server-only';

import { z } from 'zod';
import type { SsoProviderView } from '@/lib/contracts';
import type { SsoProviderConfig } from '@/lib/engine';

/**
 * The provider registry — configuration, not data.
 *
 * Providers are read from the ENVIRONMENT rather than from the database, which is
 * a deliberate split:
 *
 *   * the client SECRET must not be in a table that a database dump, a backup or
 *     an over-broad admin console could expose. A stolen secret lets somebody
 *     impersonate this application to the university's identity provider.
 *   * the role-provisioning POLICY is in the database (`sso_role_mappings`),
 *     because an administrator must be able to change it and every change must
 *     be audited.
 *
 * BUILD-SPEC §14 puts "the university's real client id/secret/discovery URL" in
 * the deployment step, which is exactly this shape: nothing here needs a
 * credential to build or to test, and the mock provider used by the test suites
 * is configured through the same variables.
 *
 * ## Configuration
 *
 *   SSO_PROVIDERS=university,partner      # the slugs, without the protocol
 *   SSO_UNIVERSITY_ISSUER=https://idp.university.test
 *   SSO_UNIVERSITY_CLIENT_ID=exam-portal
 *   SSO_UNIVERSITY_CLIENT_SECRET=…
 *   SSO_UNIVERSITY_AUTHORIZATION_ENDPOINT=…   # or let discovery fill these
 *   SSO_UNIVERSITY_TOKEN_ENDPOINT=…
 *   SSO_UNIVERSITY_JWKS_URI=…
 *   SSO_UNIVERSITY_ORG_ID=<uuid>          # which org new users land in…
 *   SSO_UNIVERSITY_ORG_SLUG=demo-institute  # …or name it by slug
 *   SSO_UNIVERSITY_GROUPS_CLAIM=groups
 *   SSO_UNIVERSITY_LABEL=University login
 *   SSO_CLAIM_ELEVATION=true              # may a verified claim grant staff?
 */

const ProviderEnv = z.object({
  issuer: z.url(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  authorizationEndpoint: z.url(),
  tokenEndpoint: z.url(),
  jwksUri: z.url(),
  label: z.string().min(1).max(100),
  groupsClaim: z.string().max(64),
  orgId: z.uuid().nullable(),
  orgSlug: z.string().min(1).max(64).nullable(),
  scopes: z.array(z.string().min(1)).max(10),
  clockSkewSec: z.number().int().min(0).max(600),
  maxAgeSec: z.number().int().min(0).max(86_400),
  allowUnverifiedEmail: z.boolean(),
});

export interface LoadedProvider extends SsoProviderConfig {
  /** Never leaves this module's callers; never logged, never returned. */
  clientSecret: string;
  /**
   * The organisation named by SLUG rather than by id.
   *
   * A deployment knows "these logins belong to the Demo Institute" long before it
   * knows that org's UUID, and a seeded or migrated environment assigns the UUID
   * at install time. The service resolves the slug to an id before provisioning;
   * `ORG_ID` still wins when both are set.
   */
  orgSlug: string | null;
}

const envKey = (slug: string, suffix: string) =>
  `SSO_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${suffix}`;

function readEnv(slug: string, suffix: string): string | undefined {
  const value = process.env[envKey(slug, suffix)];
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

/** The configured slugs, as `oidc:<name>`. */
export function configuredProviderSlugs(): string[] {
  const list = (process.env.SSO_PROVIDERS ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => /^[a-z0-9][a-z0-9_-]{1,48}$/.test(name));

  return [...new Set(list)].map((name) => `oidc:${name}`);
}

/**
 * May a verified group claim grant a staff role on this deployment?
 *
 * Off unless explicitly switched on. An institution that has not thought about
 * which directory groups mean "examiner" should not discover the answer by
 * someone becoming one — so silence means "no", and the engine's
 * `provisioningDecision()` records every mapping it refused for that reason.
 */
export function claimElevationEnabled(): boolean {
  return (process.env.SSO_CLAIM_ELEVATION ?? '').trim().toLowerCase() === 'true';
}

/**
 * One provider's configuration, or null when it is not configured.
 *
 * Returns null rather than throwing: an unconfigured provider slug is a request
 * for something that does not exist (404), not a server fault, and a login page
 * listing a provider the deployment has since removed must not crash the route.
 */
export function loadProvider(slug: string): LoadedProvider | null {
  if (!configuredProviderSlugs().includes(slug)) return null;

  const name = slug.split(':')[1] ?? '';

  const parsed = ProviderEnv.safeParse({
    issuer: readEnv(name, 'ISSUER'),
    clientId: readEnv(name, 'CLIENT_ID'),
    clientSecret: readEnv(name, 'CLIENT_SECRET'),
    authorizationEndpoint: readEnv(name, 'AUTHORIZATION_ENDPOINT'),
    tokenEndpoint: readEnv(name, 'TOKEN_ENDPOINT'),
    jwksUri: readEnv(name, 'JWKS_URI'),
    label: readEnv(name, 'LABEL') ?? `${name} login`,
    groupsClaim: readEnv(name, 'GROUPS_CLAIM') ?? 'groups',
    orgId: readEnv(name, 'ORG_ID') ?? null,
    orgSlug: readEnv(name, 'ORG_SLUG') ?? null,
    scopes: (readEnv(name, 'SCOPES') ?? 'profile email')
      .split(/[\s,]+/)
      .filter((scope) => scope.length > 0),
    clockSkewSec: Number(readEnv(name, 'CLOCK_SKEW_SEC') ?? 60),
    maxAgeSec: Number(readEnv(name, 'MAX_AGE_SEC') ?? 600),
    allowUnverifiedEmail:
      (readEnv(name, 'ALLOW_UNVERIFIED_EMAIL') ?? '').toLowerCase() === 'true',
  });

  if (!parsed.success) {
    console.error(
      `[sso] provider "${slug}" is listed in SSO_PROVIDERS but its configuration is incomplete: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.')} ${issue.message}`)
        .join('; ')}`,
    );
    return null;
  }

  return {
    slug,
    protocol: 'oidc',
    label: parsed.data.label,
    issuer: parsed.data.issuer,
    clientId: parsed.data.clientId,
    clientSecret: parsed.data.clientSecret,
    authorizationEndpoint: parsed.data.authorizationEndpoint,
    tokenEndpoint: parsed.data.tokenEndpoint,
    jwksUri: parsed.data.jwksUri,
    // Filled in by the caller, which knows the public origin of this request.
    redirectUri: '',
    scopes: parsed.data.scopes,
    groupsClaim: parsed.data.groupsClaim,
    orgId: parsed.data.orgId,
    orgSlug: parsed.data.orgSlug,
    clockSkewSec: parsed.data.clockSkewSec,
    maxAgeSec: parsed.data.maxAgeSec,
    allowUnverifiedEmail: parsed.data.allowUnverifiedEmail,
  };
}

/** What the login page may know: a name and a slug. Never a secret. */
export function providerViews(): SsoProviderView[] {
  return configuredProviderSlugs()
    .map((slug) => loadProvider(slug))
    .filter((provider): provider is LoadedProvider => provider !== null)
    .map((provider) => ({
      slug: provider.slug,
      label: provider.label,
      protocol: provider.protocol,
    }));
}

/** The redirect URI for a provider, derived from this request's public origin. */
export function redirectUriFor(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/api/v1/auth/sso/callback`;
}
