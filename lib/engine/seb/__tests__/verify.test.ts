import { describe, expect, it } from 'vitest';
import {
  canonicaliseRequestUrl,
  gatedAttemptId,
  isSebDigest,
  readSebHashes,
  sebRequestHash,
  timingSafeHexEqual,
  verifySebRequest,
} from '../verify';
import { DEFAULT_SEB_SETTINGS, type SebKeySet, type SebSettings } from '../types';

/**
 * The verification, driven with a STUB hasher.
 *
 * The stub makes the decision logic testable exhaustively without a crypto
 * dependency — which is the whole reason the hash is injected. That the real
 * `node:crypto` digest agrees with SEB's published arithmetic is asserted in
 * tests/unit/seb-hash.test.ts and again against the live gate in the integration
 * suite; here, `sha256` is a function whose output we control, so every branch of
 * "which key matched, and why not" can be reached on purpose.
 */

/**
 * A stub digest.
 *
 * It has to produce 64 HEX characters, because `isSebDigest()` refuses anything
 * else — a header that is not digest-shaped is treated as no header at all, which
 * is itself one of the behaviours under test. (The first version of this stub
 * returned `hash(<input>)`, which is not hex, and every acceptance case failed
 * with `no_seb_header`: the stub was being refused by the rule it was meant to
 * exercise.)
 */
const stubSha256 = (input: string): string => {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  let c = 0x9e3779b9;
  let d = 0x7f4a7c15;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    a = Math.imul(a ^ code, 16777619) >>> 0;
    b = Math.imul(b + code + index, 2246822519) >>> 0;
    c = Math.imul(c ^ (code + index), 3266489917) >>> 0;
    d = Math.imul(d + Math.imul(code, index + 1), 668265263) >>> 0;
  }
  return [a, b, c, d]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
};

/** What a correct client would send for this url+key under the stub. */
const expectedHash = (url: string, key: string) => stubSha256(url + key);

const CONFIG_KEY = 'a'.repeat(64);
const BEK_1 = 'b'.repeat(64);
const BEK_2 = 'c'.repeat(64);

const KEYS: SebKeySet = { configKey: CONFIG_KEY, browserExamKeys: [BEK_1, BEK_2] };
const REQUIRED: SebSettings = { ...DEFAULT_SEB_SETTINGS, require_seb: true };
const URL_UNDER_TEST = 'https://exams.university.test/exam/8a0e1f2c-0000-4000-8000-000000000001';

describe('canonicaliseRequestUrl', () => {
  it('keeps the query string, which SEB hashes', () => {
    expect(canonicaliseRequestUrl('https://x.test/a?b=1&c=2')).toBe('https://x.test/a?b=1&c=2');
  });

  it('drops the fragment, which never reaches the server', () => {
    expect(canonicaliseRequestUrl('https://x.test/a?b=1#section')).toBe('https://x.test/a?b=1');
    expect(canonicaliseRequestUrl('https://x.test/a#')).toBe('https://x.test/a');
  });

  it('leaves a url with neither alone', () => {
    expect(canonicaliseRequestUrl('https://x.test/a')).toBe('https://x.test/a');
  });
});

describe('timingSafeHexEqual', () => {
  it('matches equal digests regardless of case and surrounding space', () => {
    expect(timingSafeHexEqual('ABCD', 'abcd')).toBe(true);
    expect(timingSafeHexEqual('  abcd  ', 'abcd')).toBe(true);
  });

  it('refuses different digests, different lengths and the empty string', () => {
    expect(timingSafeHexEqual('abcd', 'abce')).toBe(false);
    expect(timingSafeHexEqual('abcd', 'abcde')).toBe(false);
    expect(timingSafeHexEqual('', '')).toBe(false);
    expect(timingSafeHexEqual('abcd', '')).toBe(false);
  });
});

describe('isSebDigest', () => {
  it('accepts exactly 64 hex characters', () => {
    expect(isSebDigest('f'.repeat(64))).toBe(true);
    expect(isSebDigest('F'.repeat(64))).toBe(true);
    expect(isSebDigest(` ${'0'.repeat(64)} `)).toBe(true);
  });

  it('rejects anything else, including a near miss', () => {
    expect(isSebDigest('f'.repeat(63))).toBe(false);
    expect(isSebDigest('f'.repeat(65))).toBe(false);
    expect(isSebDigest(`${'f'.repeat(63)}g`)).toBe(false);
    expect(isSebDigest(null)).toBe(false);
    expect(isSebDigest(undefined)).toBe(false);
    expect(isSebDigest('')).toBe(false);
  });
});

describe('readSebHashes', () => {
  it('reads all four header names, lower-cased', () => {
    const headers: Record<string, string> = {
      'x-safeexambrowser-configkeyhash': 'a',
      'x-safeexambrowser-requesthash': 'b',
      'x-seb-config-key-hash': 'c',
      'x-seb-request-hash': 'd',
    };
    expect(readSebHashes((name) => headers[name] ?? null)).toEqual({
      configKeyHash: 'a',
      requestHash: 'b',
      jsConfigKeyHash: 'c',
      jsRequestHash: 'd',
    });
  });
});

describe('verifySebRequest · an exam that does not require SEB', () => {
  it('accepts every request, header or no header', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: {},
      keys: { configKey: null, browserExamKeys: [] },
      settings: DEFAULT_SEB_SETTINGS,
      sha256: stubSha256,
    });
    expect(verdict).toEqual({ required: false, accepted: true });
  });
});

describe('verifySebRequest · acceptance', () => {
  it('accepts a correct Config Key hash', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash(URL_UNDER_TEST, CONFIG_KEY) },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toEqual({
      required: true,
      accepted: true,
      matched: 'config_key',
      viaJsApi: false,
    });
  });

  it('accepts a correct Browser Exam Key hash from ANY stored key', () => {
    for (const key of [BEK_1, BEK_2]) {
      const verdict = verifySebRequest({
        url: URL_UNDER_TEST,
        hashes: { requestHash: expectedHash(URL_UNDER_TEST, key) },
        keys: KEYS,
        settings: REQUIRED,
        sha256: stubSha256,
      });
      expect(verdict).toMatchObject({ accepted: true, matched: 'browser_exam_key' });
    }
  });

  it('accepts the WKWebView JS-API headers and says so', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { jsConfigKeyHash: expectedHash(URL_UNDER_TEST, CONFIG_KEY) },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toEqual({
      required: true,
      accepted: true,
      matched: 'config_key',
      viaJsApi: true,
    });
  });

  it('tries every supplied hash: a stale Config Key does not mask a good BEK', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: {
        configKeyHash: 'd'.repeat(64),
        requestHash: expectedHash(URL_UNDER_TEST, BEK_2),
      },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: true, matched: 'browser_exam_key' });
  });
});

describe('verifySebRequest · refusal', () => {
  it('refuses a request with no SEB header at all', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: {},
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'no_seb_header' });
    expect(verdict.accepted === false && verdict.message).toMatch(/only be sat in Safe Exam Browser/i);
  });

  it('refuses a FORGED hash — the server recomputes, so a guess cannot pass', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: 'f'.repeat(64) },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'hash_mismatch' });
  });

  it('refuses a hash computed over a DIFFERENT url', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash('https://exams.university.test/other', CONFIG_KEY) },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'hash_mismatch' });
  });

  it('refuses a hash computed with a key the exam does not hold', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash(URL_UNDER_TEST, 'e'.repeat(64)) },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'hash_mismatch' });
  });

  it('refuses a malformed header rather than treating it as a miss', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: 'not-a-digest' },
      keys: KEYS,
      settings: REQUIRED,
      sha256: stubSha256,
    });
    // A header that is not a digest is no header at all, so the message is the
    // one that tells the candidate what to open.
    expect(verdict).toMatchObject({ accepted: false, reason: 'no_seb_header' });
  });

  it('refuses when the exam requires SEB and holds no key, and blames the configuration', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash(URL_UNDER_TEST, CONFIG_KEY) },
      keys: { configKey: null, browserExamKeys: [] },
      settings: REQUIRED,
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'no_keys_configured' });
    expect(verdict.accepted === false && verdict.message).toMatch(/configuration problem/i);
  });

  it('ignores a key stored in the wrong shape', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash(URL_UNDER_TEST, 'short-key') },
      keys: { configKey: 'short-key', browserExamKeys: [] },
      settings: REQUIRED,
      sha256: stubSha256,
    });
    // The key is not a 64-hex digest, so it is not a key: no_keys_configured,
    // not a silent acceptance of a weak secret.
    expect(verdict).toMatchObject({ accepted: false, reason: 'no_keys_configured' });
  });

  it('refuses the JS-API headers when the exam has them switched off', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { jsConfigKeyHash: expectedHash(URL_UNDER_TEST, CONFIG_KEY) },
      keys: KEYS,
      settings: { ...REQUIRED, allow_js_api: false },
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'no_seb_header' });
  });

  it('refuses a key kind the exam does not accept', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { requestHash: expectedHash(URL_UNDER_TEST, BEK_1) },
      keys: KEYS,
      settings: { ...REQUIRED, accept_keys: ['config_key'] },
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'key_kind_not_accepted' });
  });

  it('accepts the kind the exam does restrict itself to', () => {
    const verdict = verifySebRequest({
      url: URL_UNDER_TEST,
      hashes: { configKeyHash: expectedHash(URL_UNDER_TEST, CONFIG_KEY) },
      keys: KEYS,
      settings: { ...REQUIRED, accept_keys: ['config_key'] },
      sha256: stubSha256,
    });
    expect(verdict).toMatchObject({ accepted: true, matched: 'config_key' });
  });
});

describe('sebRequestHash', () => {
  it('hashes the canonical url concatenated with the key, lower-cased', () => {
    expect(sebRequestHash('https://x.test/a#frag', 'KEY', (input) => input.toUpperCase())).toBe(
      'https://x.test/akey',
    );
  });
});

describe('gatedAttemptId', () => {
  const attempt = '8a0e1f2c-0000-4000-8000-000000000001';

  it('gates the runner and every attempt-scoped endpoint', () => {
    expect(gatedAttemptId(`/exam/${attempt}`)).toBe(attempt);
    expect(gatedAttemptId(`/exam/${attempt}/anything`)).toBe(attempt);
    expect(gatedAttemptId(`/api/v1/attempts/${attempt}`)).toBe(attempt);
    expect(gatedAttemptId(`/api/v1/attempts/${attempt}/responses/x`)).toBe(attempt);
    expect(gatedAttemptId(`/API/V1/ATTEMPTS/${attempt.toUpperCase()}`)).toBe(attempt);
  });

  it('does NOT gate the paths a locked-down exam still needs', () => {
    // The phone hand-off: a phone cannot run SEB, and gating it would make a
    // photo answer impossible on a locked-down exam.
    expect(gatedAttemptId('/capture/abc123')).toBeNull();
    // The portal, the login page and the refusal page itself.
    expect(gatedAttemptId('/student')).toBeNull();
    expect(gatedAttemptId('/login')).toBeNull();
    expect(gatedAttemptId('/seb-required')).toBeNull();
    expect(gatedAttemptId('/api/v1/auth/login')).toBeNull();
    // Not an attempt id.
    expect(gatedAttemptId('/exam/not-a-uuid')).toBeNull();
    expect(gatedAttemptId('/api/v1/attempts')).toBeNull();
  });
});
