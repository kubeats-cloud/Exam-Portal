import { createServer, type Server } from 'node:http';
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/**
 * A mock OpenID Connect provider, for the test suites only.
 *
 * ## Why this is a standalone server and not a route in the app
 *
 * It would have been easier to add `/api/test/oidc/*` behind an environment flag.
 * That is also how a test-only identity provider ends up deployed: one wrong flag
 * in one environment and the application ships an endpoint that mints valid
 * tokens for any subject anyone asks for. There is no flag to get wrong if the
 * code is not in the bundle.
 *
 * So this lives under `tests/`, is started by the suite that needs it, and the
 * application reaches it the same way it will reach a real identity provider: over
 * HTTP, at the issuer the environment names.
 *
 * ## What it implements
 *
 *   GET  /.well-known/openid-configuration   discovery
 *   GET  /jwks                               the signing key, as a JWK
 *   GET  /authorize                          redirects straight back with a code
 *   POST /token                              exchanges the code for an ID token
 *
 * It signs with a real RS256 key pair generated at start-up, so the application's
 * signature verification is exercised for real rather than stubbed. It also
 * records what it was asked, so a test can assert that PKCE and the client secret
 * actually arrived.
 */

export interface MockOidcUser {
  sub: string;
  email?: string | undefined;
  emailVerified?: boolean | undefined;
  name?: string | undefined;
  groups?: string[] | undefined;
}

export interface MockOidcOptions {
  clientId: string;
  clientSecret: string;
  /** The person the next authorization will sign in. */
  user: MockOidcUser;
  /**
   * Bind a specific port rather than an ephemeral one.
   *
   * The end-to-end run needs this: the application's environment has to name the
   * issuer before anything is running, and the ID token's `iss` is this server's
   * own origin — so the port cannot be discovered after the fact. (The first
   * version forwarded a fixed port to an ephemeral one, and every login was
   * refused with `issuer_mismatch`, correctly: the token said the ephemeral
   * origin and the application expected the fixed one.)
   */
  port?: number | undefined;
}

interface PendingCode {
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
  user: MockOidcUser;
}

export interface MockOidc {
  issuer: string;
  jwksUri: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Change who the next login returns. */
  setUser(user: MockOidcUser): void;
  /** Override the next ID token's claims, to test a refusal. */
  tamper(claims: Record<string, unknown> | null): void;
  /** What the token endpoint last received, for asserting PKCE and auth. */
  lastTokenRequest(): { body: Record<string, string>; authorization: string | null } | null;
  close(): Promise<void>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export async function startMockOidc(options: MockOidcOptions): Promise<MockOidc> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  const kid = createHash('sha256').update(jwk.n ?? '').digest('hex').slice(0, 16);

  let user = options.user;
  let tampered: Record<string, unknown> | null = null;
  let lastToken: { body: Record<string, string>; authorization: string | null } | null = null;

  const codes = new Map<string, PendingCode>();

  let issuer = '';

  const signIdToken = (claims: Record<string, unknown>): string => {
    const header = { alg: 'RS256', typ: 'JWT', kid };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign('sha256').update(signingInput).sign(privateKey);
    return `${signingInput}.${base64url(signature)}`;
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', issuer || 'http://127.0.0.1');

    const json = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      response.end(payload);
    };

    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }

    if (url.pathname === '/jwks') {
      return json(200, { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] });
    }

    if (url.pathname === '/authorize') {
      /**
       * No login form: this redirects straight back with a code.
       *
       * The thing under test is OUR half of the flow — state, PKCE, the
       * signature, the claims, the provisioning — not a password box.
       */
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const nonce = url.searchParams.get('nonce') ?? '';
      const challenge = url.searchParams.get('code_challenge') ?? '';

      if (redirectUri === '' || state === '') {
        return json(400, { error: 'invalid_request' });
      }

      const code = randomUUID();
      codes.set(code, { nonce, codeChallenge: challenge, redirectUri, user });

      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', state);
      back.searchParams.set('iss', issuer);

      response.writeHead(302, { location: back.toString() });
      return response.end();
    }

    if (url.pathname === '/token' && request.method === 'POST') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += String(chunk);
      });
      request.on('end', () => {
        const body = Object.fromEntries(new URLSearchParams(raw)) as Record<string, string>;
        lastToken = { body, authorization: request.headers.authorization ?? null };

        // Client authentication, as a real provider would.
        const expected = `Basic ${Buffer.from(
          `${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`,
        ).toString('base64')}`;
        if (request.headers.authorization !== expected) {
          return json(401, { error: 'invalid_client' });
        }

        const pending = codes.get(body.code ?? '');
        if (!pending) return json(400, { error: 'invalid_grant' });
        codes.delete(body.code ?? '');

        /**
         * PKCE, verified properly.
         *
         * If this were waved through, the application could stop sending a
         * verifier and no test would notice — so the mock checks it the way the
         * RFC says, and `lastTokenRequest()` lets a test assert it was sent.
         */
        const verifier = body.code_verifier ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (verifier === '' || challenge !== pending.codeChallenge) {
          return json(400, { error: 'invalid_grant', error_description: 'PKCE check failed' });
        }

        if (body.redirect_uri !== pending.redirectUri) {
          return json(400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const claims: Record<string, unknown> = {
          iss: issuer,
          sub: pending.user.sub,
          aud: options.clientId,
          exp: nowSec + 300,
          iat: nowSec,
          nonce: pending.nonce,
          ...(pending.user.email === undefined ? {} : { email: pending.user.email }),
          email_verified: pending.user.emailVerified ?? false,
          ...(pending.user.name === undefined ? {} : { name: pending.user.name }),
          ...(pending.user.groups === undefined ? {} : { groups: pending.user.groups }),
          ...(tampered ?? {}),
        };

        return json(200, {
          token_type: 'Bearer',
          expires_in: 300,
          id_token: signIdToken(claims),
          access_token: randomUUID(),
        });
      });
      return undefined;
    }

    return json(404, { error: 'not_found' });
  });

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}`;

  return {
    issuer,
    jwksUri: `${issuer}/jwks`,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    setUser(next) {
      user = next;
    },
    tamper(claims) {
      tampered = claims;
    },
    lastTokenRequest() {
      return lastToken;
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * The environment a mock provider needs, as the application reads it.
 *
 * Returned rather than applied, so a caller decides whether to set it on
 * `process.env` (an in-process integration test) or to pass it to a spawned
 * server (the end-to-end run).
 */
export function mockProviderEnv(
  mock: MockOidc,
  options: { slug: string; clientId: string; clientSecret: string; orgId?: string | undefined },
): Record<string, string> {
  const prefix = `SSO_${options.slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return {
    SSO_PROVIDERS: options.slug,
    [`${prefix}_ISSUER`]: mock.issuer,
    [`${prefix}_CLIENT_ID`]: options.clientId,
    [`${prefix}_CLIENT_SECRET`]: options.clientSecret,
    [`${prefix}_AUTHORIZATION_ENDPOINT`]: mock.authorizationEndpoint,
    [`${prefix}_TOKEN_ENDPOINT`]: mock.tokenEndpoint,
    [`${prefix}_JWKS_URI`]: mock.jwksUri,
    [`${prefix}_LABEL`]: 'Mock University',
    [`${prefix}_GROUPS_CLAIM`]: 'groups',
    ...(options.orgId ? { [`${prefix}_ORG_ID`]: options.orgId } : {}),
  };
}
