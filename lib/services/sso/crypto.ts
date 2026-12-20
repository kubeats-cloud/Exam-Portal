import 'server-only';

import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import { JwkSet, SsoLoginState, type Jwk } from '@/lib/contracts';
import { fail, issue, ok, type Result } from '@/lib/engine';

/**
 * The cryptography the SSO flow needs, kept out of `lib/engine` because that
 * folder may not import a Node builtin — and because an RSA signature verifier is
 * not something to write by hand.
 *
 * Everything here is `node:crypto`. There is no new dependency: Node 22 verifies
 * RS256 natively and builds a public key straight from a JWK, so the JWKS path
 * needs no library and nothing new reaches `npm audit`.
 */

export const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

export const sha256Base64Url = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('base64url');

/** A URL-safe random token: state, nonce and the PKCE verifier. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/* ---------------------------------------------------------------------------
 * The login-state cookie
 * ------------------------------------------------------------------------- */

/**
 * The login attempt travels in a SIGNED cookie, not in the database.
 *
 * It is worthless after ten minutes, belongs to exactly one browser, and a table
 * would mean a write on every press of the login button plus a sweeper for the
 * attempts nobody came back from.
 *
 * SIGNED, because the `state` parameter's whole job is to prove that the callback
 * belongs to a login this browser started. If a candidate could edit the cookie,
 * they could make any callback match — which is the cross-site request forgery
 * the parameter exists to prevent. The key is the service-role key, which is
 * already the deployment's most sensitive secret and is never sent to a browser.
 */
const STATE_COOKIE_VERSION = 'v1';

function stateKey(): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  if (key.length < 20) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY is required to sign the SSO login-state cookie',
    );
  }
  return key;
}

export function signLoginState(state: SsoLoginState): string {
  const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
  const mac = createHmac('sha256', stateKey())
    .update(`${STATE_COOKIE_VERSION}.${payload}`)
    .digest('base64url');
  return `${STATE_COOKIE_VERSION}.${payload}.${mac}`;
}

export function readLoginState(cookie: string | undefined | null): Result<SsoLoginState> {
  if (!cookie || cookie.length > 4096) {
    return fail(issue('state', 'required', 'this login did not start in this browser'));
  }

  const parts = cookie.split('.');
  if (parts.length !== 3 || parts[0] !== STATE_COOKIE_VERSION) {
    return fail(issue('state', 'invalid_type', 'the login state is not in a form this server wrote'));
  }

  const [version, payload, mac] = parts as [string, string, string];
  const expected = createHmac('sha256', stateKey())
    .update(`${version}.${payload}`)
    .digest('base64url');

  // Constant-time: the MAC is the thing an attacker would be guessing.
  const macBuffer = Buffer.from(mac, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (macBuffer.length !== expectedBuffer.length || !timingSafeEqual(macBuffer, expectedBuffer)) {
    return fail(issue('state', 'not_allowed', 'the login state has been tampered with'));
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return fail(issue('state', 'invalid_type', 'the login state is unreadable'));
  }

  const parsed = SsoLoginState.safeParse(decoded);
  if (!parsed.success) {
    return fail(issue('state', 'invalid_type', 'the login state is not shaped as this server writes it'));
  }

  return ok(parsed.data);
}

/* ---------------------------------------------------------------------------
 * ID-token signature verification
 * ------------------------------------------------------------------------- */

export interface JwtParts {
  header: { alg?: string; kid?: string; typ?: string };
  payload: unknown;
  signingInput: string;
  signature: Buffer;
}

/** Splits a compact JWS without verifying anything. */
export function decodeJwt(token: string): Result<JwtParts> {
  const segments = token.split('.');
  if (segments.length !== 3) {
    return fail(issue('idToken', 'invalid_type', 'the ID token is not a compact JWT'));
  }

  const [headerPart, payloadPart, signaturePart] = segments as [string, string, string];

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    const payload: unknown = JSON.parse(
      Buffer.from(payloadPart, 'base64url').toString('utf8'),
    );

    return ok({
      header,
      payload,
      signingInput: `${headerPart}.${payloadPart}`,
      signature: Buffer.from(signaturePart, 'base64url'),
    });
  } catch {
    return fail(issue('idToken', 'invalid_type', 'the ID token could not be decoded'));
  }
}

/**
 * Algorithms this application accepts.
 *
 * An ALLOW-LIST, and `none` is not on it. "alg: none" is the oldest JWT attack
 * there is — a token that asserts it needs no signature — and a verifier that
 * takes the algorithm from the token it is verifying has already lost. RSA and
 * ECDSA families only; HMAC families are excluded deliberately, because an HS256
 * token verified against a public key is the second-oldest JWT attack.
 */
const ACCEPTED_ALGORITHMS = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384']);

const ALGORITHM_DIGEST: Record<string, string> = {
  RS256: 'sha256',
  RS384: 'sha384',
  RS512: 'sha512',
  ES256: 'sha256',
  ES384: 'sha384',
};

/** Fetches and caches a provider's signing keys. */
const jwksCache = new Map<string, { keys: Jwk[]; expiresAtMs: number }>();
const JWKS_TTL_MS = 10 * 60 * 1000;

export function forgetJwks(jwksUri?: string): void {
  if (jwksUri) jwksCache.delete(jwksUri);
  else jwksCache.clear();
}

async function fetchJwks(jwksUri: string, force = false): Promise<Jwk[]> {
  const cached = jwksCache.get(jwksUri);
  if (!force && cached && cached.expiresAtMs > Date.now()) return cached.keys;

  const response = await fetch(jwksUri, {
    headers: { accept: 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    throw new Error(`the identity provider's key set could not be read (${response.status})`);
  }

  const parsed = JwkSet.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("the identity provider's key set is not a JWKS");
  }

  jwksCache.set(jwksUri, { keys: parsed.data.keys, expiresAtMs: Date.now() + JWKS_TTL_MS });
  return parsed.data.keys;
}

/**
 * Verifies an ID token's SIGNATURE and returns its payload.
 *
 * The claims are NOT checked here — `validateIdTokenClaims()` in `lib/engine`
 * does that, purely and exhaustively. Splitting them is what lets the claim rules
 * be unit-tested at their edges without a key pair, and keeps this function to
 * the one thing that needs a crypto library.
 *
 * A key is matched by `kid` when the token names one; when it does not, every key
 * in the set is tried. An unknown `kid` triggers ONE re-fetch of the key set,
 * because an identity provider rotating its keys is a normal event and a cached
 * key set is the one thing that would otherwise make it an outage.
 */
export async function verifyIdTokenSignature(
  token: string,
  jwksUri: string,
): Promise<Result<unknown>> {
  const decoded = decodeJwt(token);
  if (!decoded.ok) return decoded;

  const { header, signingInput, signature, payload } = decoded.value;
  const alg = header.alg ?? '';

  if (!ACCEPTED_ALGORITHMS.has(alg)) {
    return fail(
      issue(
        'idToken',
        'not_allowed',
        `the ID token is signed with "${alg || 'none'}", which this server does not accept`,
      ),
    );
  }

  const digest = ALGORITHM_DIGEST[alg];
  if (!digest) {
    return fail(issue('idToken', 'not_allowed', 'unsupported signature algorithm'));
  }

  const tryKeys = (keys: Jwk[]): boolean => {
    const candidates = header.kid ? keys.filter((key) => key.kid === header.kid) : keys;

    for (const jwk of candidates) {
      try {
        const keyObject = createPublicKey({ key: jwk as never, format: 'jwk' });
        const options =
          alg.startsWith('ES') ? { dsaEncoding: 'ieee-p1363' as const } : undefined;
        const valid = verifySignature(
          digest,
          Buffer.from(signingInput, 'utf8'),
          options ? { key: keyObject, ...options } : keyObject,
          signature,
        );
        if (valid) return true;
      } catch {
        // A key of the wrong type or a malformed JWK is simply not the key that
        // signed this token; try the next one rather than failing the login.
        continue;
      }
    }
    return false;
  };

  let keys: Jwk[];
  try {
    keys = await fetchJwks(jwksUri);
  } catch (cause) {
    return fail(
      issue('idToken', 'inconsistent', cause instanceof Error ? cause.message : String(cause)),
    );
  }

  if (tryKeys(keys)) return ok(payload);

  // One re-fetch, in case the provider has rotated since the cache was filled.
  try {
    if (tryKeys(await fetchJwks(jwksUri, true))) return ok(payload);
  } catch {
    // Fall through to the refusal below: a failed re-fetch is not extra
    // information, and the first failure is the one worth reporting.
  }

  return fail(
    issue(
      'idToken',
      'not_allowed',
      "the ID token's signature does not match any of the identity provider's published keys",
    ),
  );
}
