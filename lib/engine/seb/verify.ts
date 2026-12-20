import { acceptsKeyKind } from './policy';
import {
  SEB_CONFIG_KEY_HEADER,
  SEB_JS_CONFIG_KEY_HEADER,
  SEB_JS_REQUEST_HASH_HEADER,
  SEB_REQUEST_HASH_HEADER,
  type SebKeyKind,
  type SebKeySet,
  type SebSettings,
  type SebVerdict,
} from './types';

/**
 * The verification itself: recompute, then compare.
 *
 * ## Why the hash function is injected
 *
 * `lib/engine` may not import a Node builtin — the purity guard enforces it — and
 * SHA-256 is not something to reimplement in order to satisfy a lint rule. A
 * hand-rolled digest that is subtly wrong would make this control silently accept
 * or silently reject everything, which is the worst failure mode a security check
 * has.
 *
 * So the ENGINE owns the decision — which headers carry a hash, which keys to try,
 * what a refusal says, how the URL is canonicalised — and the caller supplies the
 * digest from `node:crypto`. The unit tests drive it with a stub hasher, so the
 * decision logic is tested exhaustively without a crypto dependency; the
 * integration tests drive it with the real one and assert against published SEB
 * test vectors.
 *
 * ## The URL has to be the one the BROWSER asked for
 *
 * SEB hashes the absolute request URL. A standalone Node server binds `0.0.0.0`,
 * so `new URL(request.url)` yields `http://0.0.0.0:3100/...` — a URL no candidate
 * ever typed, and a hash that therefore never matches. The caller resolves the
 * public origin first (`APP_BASE_URL` → `x-forwarded-*` → `Host` → the request
 * URL, the Pass 8 chain) and hands the result in. This is the single most likely
 * cause of "SEB refuses every candidate" in a new deployment, so it is said here,
 * in the function's own documentation, as well as in the verification document.
 */

export type Sha256Hex = (input: string) => string;

/**
 * The URL as SEB hashed it.
 *
 * The fragment is dropped because it never leaves the browser. The query string
 * is KEPT: SEB hashes the URL it requested, query and all, and Moodle's
 * long-standing implementation does the same — dropping it here would reject
 * every request that carries one.
 */
export function canonicaliseRequestUrl(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/** `SHA-256(url + key)`, lowercase hex — the SEB request hash. */
export function sebRequestHash(url: string, key: string, sha256: Sha256Hex): string {
  return sha256(canonicaliseRequestUrl(url) + key).toLowerCase();
}

/**
 * Constant-time comparison of two hex digests.
 *
 * Both values are hashes rather than secrets, so a timing leak here would reveal
 * only how much of a digest an attacker had already guessed — but the digest is
 * the thing being guessed, so the comparison is written without an early return
 * anyway. Length is compared first and separately: it is not secret, and a
 * length-dependent loop would otherwise be the leak.
 */
export function timingSafeHexEqual(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (left.length !== right.length || left.length === 0) return false;

  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

/** A 64-character lowercase hex string — the shape both SEB keys and hashes take. */
export function isSebDigest(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim());
}

/** The hashes a request carried, by source. */
export interface SebRequestHashes {
  /** `X-SafeExamBrowser-ConfigKeyHash`, set by SEB itself. */
  configKeyHash?: string | null | undefined;
  /** `X-SafeExamBrowser-RequestHash`, set by SEB itself. */
  requestHash?: string | null | undefined;
  /** The WKWebView JS-API substitute for the Config Key hash. */
  jsConfigKeyHash?: string | null | undefined;
  /** The WKWebView JS-API substitute for the Browser Exam Key hash. */
  jsRequestHash?: string | null | undefined;
}

/**
 * Reads the four header names this application understands.
 *
 * Takes a lookup function rather than a `Headers`, so the engine stays free of
 * the fetch types and the same code serves a route handler, the proxy and a test
 * table.
 */
export function readSebHashes(get: (name: string) => string | null): SebRequestHashes {
  return {
    configKeyHash: get(SEB_CONFIG_KEY_HEADER),
    requestHash: get(SEB_REQUEST_HASH_HEADER),
    jsConfigKeyHash: get(SEB_JS_CONFIG_KEY_HEADER),
    jsRequestHash: get(SEB_JS_REQUEST_HASH_HEADER),
  };
}

interface Candidate {
  kind: SebKeyKind;
  viaJsApi: boolean;
  hash: string;
}

function candidates(hashes: SebRequestHashes, allowJsApi: boolean): Candidate[] {
  const list: Candidate[] = [];

  if (isSebDigest(hashes.configKeyHash)) {
    list.push({ kind: 'config_key', viaJsApi: false, hash: hashes.configKeyHash.trim() });
  }
  if (isSebDigest(hashes.requestHash)) {
    list.push({ kind: 'browser_exam_key', viaJsApi: false, hash: hashes.requestHash.trim() });
  }

  if (allowJsApi) {
    if (isSebDigest(hashes.jsConfigKeyHash)) {
      list.push({ kind: 'config_key', viaJsApi: true, hash: hashes.jsConfigKeyHash.trim() });
    }
    if (isSebDigest(hashes.jsRequestHash)) {
      list.push({
        kind: 'browser_exam_key',
        viaJsApi: true,
        hash: hashes.jsRequestHash.trim(),
      });
    }
  }

  return list;
}

/**
 * The decision for one request.
 *
 * Refusal order matters, as it has since Pass 5, because all of these can be true
 * at once and only one of them is useful to the person reading it:
 *
 *   1. SEB is not required  → accept, say nothing.
 *   2. No key is configured → this is OUR misconfiguration, and the message says
 *      so rather than blaming the candidate's browser.
 *   3. No hash at all       → almost always an ordinary browser, so the message
 *      is the one that tells the candidate what to open.
 *   4. A hash of a kind this exam does not accept.
 *   5. A hash that matched nothing → a forged header, a stale Browser Exam Key
 *      after a SEB upgrade, or a mismatched public URL.
 */
export function verifySebRequest(input: {
  /** The absolute URL the BROWSER requested, not the one the socket saw. */
  url: string;
  hashes: SebRequestHashes;
  keys: SebKeySet;
  settings: SebSettings;
  sha256: Sha256Hex;
}): SebVerdict {
  const { url, hashes, keys, settings, sha256 } = input;

  if (!settings.require_seb) return { required: false, accepted: true };

  const configKey = isSebDigest(keys.configKey) ? keys.configKey.trim().toLowerCase() : null;
  const browserExamKeys = keys.browserExamKeys
    .filter((key) => isSebDigest(key))
    .map((key) => key.trim().toLowerCase());

  if (configKey === null && browserExamKeys.length === 0) {
    return {
      required: true,
      accepted: false,
      reason: 'no_keys_configured',
      message:
        'This exam requires Safe Exam Browser but no Config Key or Browser Exam Key has been ' +
        'set for it, so no request can be verified. Tell the invigilator: this is an exam ' +
        'configuration problem, not a problem with your computer.',
    };
  }

  const supplied = candidates(hashes, settings.allow_js_api);

  if (supplied.length === 0) {
    return {
      required: true,
      accepted: false,
      reason: 'no_seb_header',
      message:
        'This exam can only be sat in Safe Exam Browser. Open the exam configuration your ' +
        'institution provided and Safe Exam Browser will load the paper.',
    };
  }

  const acceptable = supplied.filter((candidate) => acceptsKeyKind(settings, candidate.kind));

  if (acceptable.length === 0) {
    return {
      required: true,
      accepted: false,
      reason: 'key_kind_not_accepted',
      message:
        'Safe Exam Browser sent a key of a kind this exam does not accept. Tell the ' +
        'invigilator which configuration you opened.',
    };
  }

  for (const candidate of acceptable) {
    const keysToTry =
      candidate.kind === 'config_key'
        ? configKey === null
          ? []
          : [configKey]
        : browserExamKeys;

    for (const key of keysToTry) {
      if (timingSafeHexEqual(candidate.hash, sebRequestHash(url, key, sha256))) {
        return {
          required: true,
          accepted: true,
          matched: candidate.kind,
          viaJsApi: candidate.viaJsApi,
        };
      }
    }
  }

  return {
    required: true,
    accepted: false,
    reason: 'hash_mismatch',
    message:
      'Safe Exam Browser sent a key this server could not verify. This usually means the ' +
      'configuration is out of date, or Safe Exam Browser was upgraded after the exam was set ' +
      'up. Tell the invigilator.',
  };
}

/**
 * Should this request path be verified at all?
 *
 * The gate covers the runner and every attempt-scoped endpoint, because those are
 * the requests that carry or change exam content. It deliberately does NOT cover:
 *
 *   * the login page and the student portal, which a candidate may legitimately
 *     reach from an ordinary browser before opening SEB;
 *   * `/capture/:token`, the Pass 8 phone hand-off — the phone is not running SEB
 *     and never can be, and gating it would make a photo answer impossible on a
 *     locked-down exam;
 *   * the refusal page itself, which must be reachable from the browser being
 *     refused.
 *
 * Returns the attempt id the path names, or null when the path is not gated.
 */
const ATTEMPT_PATH = /^\/(?:exam|api\/v1\/attempts)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

export function gatedAttemptId(pathname: string): string | null {
  const match = ATTEMPT_PATH.exec(pathname);
  return match?.[1]?.toLowerCase() ?? null;
}
