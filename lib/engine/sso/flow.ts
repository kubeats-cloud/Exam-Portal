import { fail, issue, ok, type Result } from '../result';
import type { SsoProviderConfig } from './types';

/**
 * The authorization-code flow, as decisions rather than as I/O.
 *
 * What is here: the shape of a code verifier, how a challenge is derived from
 * it, how the authorization URL is composed, how a callback's parameters are
 * read, and when a login attempt has gone stale. What is NOT here: generating
 * randomness, hashing, and talking to the IdP — those are the service's, because
 * they need `node:crypto` and the network.
 *
 * ## Why PKCE on a confidential client
 *
 * This application holds a client secret, so RFC 6749's original reason for PKCE
 * (a public client that cannot keep one) does not apply. PKCE is used anyway
 * because it binds the authorization code to *this* login attempt: an code
 * intercepted from the redirect — a shared lab machine's history, a proxy log, a
 * referrer header — cannot be exchanged without the verifier, which never leaves
 * the server. On a shared lab machine that is the realistic attack, and the cost
 * of defending against it is one hash.
 */

/** RFC 7636: 43-128 characters from the unreserved set. */
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export function isValidCodeVerifier(verifier: string): boolean {
  return CODE_VERIFIER.test(verifier);
}

export type Sha256Base64Url = (input: string) => string;

export interface PkcePair {
  challenge: string;
  method: 'S256';
}

/**
 * The challenge for a verifier.
 *
 * `S256` only. `plain` is in the RFC and is worth nothing — it sends the verifier
 * itself in the redirect, which is precisely what the exchange is supposed to
 * keep back — so this refuses rather than offering it as an option.
 */
export function pkceChallenge(verifier: string, sha256Base64Url: Sha256Base64Url): Result<PkcePair> {
  if (!isValidCodeVerifier(verifier)) {
    return fail(
      issue(
        'codeVerifier',
        'out_of_range',
        'a PKCE code verifier is 43 to 128 characters of A-Z a-z 0-9 - . _ ~',
      ),
    );
  }
  return ok({ challenge: sha256Base64Url(verifier), method: 'S256' });
}

export interface AuthorizationRequest {
  state: string;
  nonce: string;
  challenge: string;
  /** Where the IdP should send the browser back; must be registered with it. */
  redirectUri: string;
  /** Force a fresh authentication at the IdP, e.g. before a high-stakes exam. */
  prompt?: 'login' | 'select_account' | 'none' | undefined;
  /** `login_hint`, when the portal already knows the address. */
  loginHint?: string | null | undefined;
}

/**
 * The URL to send the browser to.
 *
 * `scope` always contains `openid` — without it the IdP need not return an ID
 * token at all, and an access token says nothing verifiable about who the person
 * is. Built with `URLSearchParams` so every value is encoded exactly once; a
 * hand-concatenated authorization URL is how a `redirect_uri` ends up
 * double-encoded and silently rejected by the IdP.
 */
export function authorizationUrl(
  provider: SsoProviderConfig,
  request: AuthorizationRequest,
): Result<string> {
  if (provider.authorizationEndpoint.trim().length === 0) {
    return fail(issue('authorizationEndpoint', 'required', 'the provider has no authorization endpoint'));
  }
  if (request.state.length < 16 || request.nonce.length < 16) {
    return fail(
      issue('state', 'out_of_range', 'state and nonce must each be at least 16 characters'),
    );
  }

  const scopes = [...new Set(['openid', ...provider.scopes])];

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: provider.clientId,
    redirect_uri: request.redirectUri,
    scope: scopes.join(' '),
    state: request.state,
    nonce: request.nonce,
    code_challenge: request.challenge,
    code_challenge_method: 'S256',
  });

  if (request.prompt) params.set('prompt', request.prompt);
  if (request.loginHint) params.set('login_hint', request.loginHint);

  const separator = provider.authorizationEndpoint.includes('?') ? '&' : '?';
  return ok(`${provider.authorizationEndpoint}${separator}${params.toString()}`);
}

export interface CallbackParams {
  code?: string | null | undefined;
  state?: string | null | undefined;
  error?: string | null | undefined;
  error_description?: string | null | undefined;
}

export interface ReadCallback {
  code: string;
  state: string;
}

/**
 * Reads the callback's query parameters.
 *
 * An IdP-reported `error` is surfaced first and verbatim-ish: a deployment
 * debugging `invalid_client` needs to see `invalid_client`, not "login failed".
 * The description is length-capped because it is attacker-influenced text that
 * will end up in a log and possibly on a screen.
 */
export function readCallbackParams(params: CallbackParams): Result<ReadCallback> {
  if (typeof params.error === 'string' && params.error.length > 0) {
    const description =
      typeof params.error_description === 'string'
        ? ` (${params.error_description.slice(0, 200)})`
        : '';
    return fail(
      issue('error', 'not_allowed', `the identity provider refused this login: ${params.error.slice(0, 80)}${description}`),
    );
  }

  if (typeof params.code !== 'string' || params.code.trim().length === 0) {
    return fail(issue('code', 'required', 'the identity provider returned no authorization code'));
  }
  if (typeof params.state !== 'string' || params.state.trim().length === 0) {
    return fail(issue('state', 'required', 'the identity provider returned no state'));
  }

  return ok({ code: params.code.trim(), state: params.state.trim() });
}

/** How long a started login may sit before the browser comes back. */
export const LOGIN_STATE_TTL_SEC = 10 * 60;

/**
 * Is the login attempt this callback refers to still live?
 *
 * Ten minutes is generous for a password and a second factor, and short enough
 * that a state value left in a shared machine's history is useless by the time
 * anyone finds it. A callback for an expired attempt is refused rather than
 * silently restarted, because restarting would drop the `redirectTo` the
 * candidate began with and land them somewhere they did not ask for.
 */
export function loginStateIsFresh(issuedAtMs: number, nowMs: number, ttlSec = LOGIN_STATE_TTL_SEC): boolean {
  if (!Number.isFinite(issuedAtMs) || !Number.isFinite(nowMs)) return false;
  const ageSec = (nowMs - issuedAtMs) / 1000;
  return ageSec >= 0 && ageSec <= ttlSec;
}
