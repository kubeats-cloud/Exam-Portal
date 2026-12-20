import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicaliseRequestUrl, sebRequestHash, verifySebRequest } from '@/lib/engine';
import { DEFAULT_SEB_SETTINGS } from '@/lib/engine';

/**
 * The REAL digest, against published vectors.
 *
 * `lib/engine/seb/__tests__/verify.test.ts` drives the decision logic with a stub
 * hasher — that is what makes every branch reachable on purpose. This file is the
 * other half: it pins the actual arithmetic, so that "the engine decides and the
 * platform hashes" cannot quietly become "the engine decides and the platform
 * hashes something else".
 *
 * ## What a real SEB client sends
 *
 *   X-SafeExamBrowser-ConfigKeyHash: SHA-256( <absolute request URL> + <Config Key> )
 *   X-SafeExamBrowser-RequestHash:   SHA-256( <absolute request URL> + <Browser Exam Key> )
 *
 * lowercase hex, the URL as requested (query included, fragment never sent). That
 * is the same arithmetic Moodle's long-standing implementation performs, and it is
 * what `sebRequestHash()` composes.
 */

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

describe('the digest itself', () => {
  it('matches the published SHA-256 vectors', () => {
    // FIPS 180-4 / NIST test vectors: if these ever fail, the platform is broken,
    // not this application — and this suite says so before anything else does.
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('produces 64 lowercase hex characters, which is what the header carries', () => {
    const digest = sha256Hex('https://exams.test/exam/abc' + 'f'.repeat(64));
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('sebRequestHash', () => {
  const url = 'https://exams.university.test/api/v1/attempts/8a0e1f2c-0000-4000-8000-000000000001/heartbeat';
  const key = 'a3f1'.repeat(16);

  it('is SHA-256 of the url concatenated with the key, in that order', () => {
    expect(sebRequestHash(url, key, sha256Hex)).toBe(sha256Hex(url + key));
  });

  it('is NOT the other order — concatenation is not commutative and neither is this', () => {
    expect(sebRequestHash(url, key, sha256Hex)).not.toBe(sha256Hex(key + url));
  });

  it('includes the query string', () => {
    const withQuery = `${url}?sessionId=abc`;
    expect(sebRequestHash(withQuery, key, sha256Hex)).toBe(sha256Hex(withQuery + key));
    expect(sebRequestHash(withQuery, key, sha256Hex)).not.toBe(
      sebRequestHash(url, key, sha256Hex),
    );
  });

  it('ignores the fragment, which a browser never sends', () => {
    expect(sebRequestHash(`${url}#q3`, key, sha256Hex)).toBe(sebRequestHash(url, key, sha256Hex));
    expect(canonicaliseRequestUrl(`${url}#q3`)).toBe(url);
  });
});

describe('end to end with the real digest', () => {
  const url = 'https://exams.university.test/exam/8a0e1f2c-0000-4000-8000-000000000001';
  const configKey = 'b'.repeat(64);
  const browserExamKey = 'c'.repeat(64);
  const settings = { ...DEFAULT_SEB_SETTINGS, require_seb: true };
  const keys = { configKey, browserExamKeys: [browserExamKey] };

  it('accepts the hash a correctly configured client would compute', () => {
    const verdict = verifySebRequest({
      url,
      hashes: { configKeyHash: sha256Hex(url + configKey) },
      keys,
      settings,
      sha256: sha256Hex,
    });
    expect(verdict).toMatchObject({ accepted: true, matched: 'config_key' });
  });

  it('accepts an UPPERCASE hash, which some clients and proxies produce', () => {
    const verdict = verifySebRequest({
      url,
      hashes: { requestHash: sha256Hex(url + browserExamKey).toUpperCase() },
      keys,
      settings,
      sha256: sha256Hex,
    });
    expect(verdict).toMatchObject({ accepted: true, matched: 'browser_exam_key' });
  });

  it('refuses a hash computed over the SOCKET url rather than the public one', () => {
    /**
     * The failure a new deployment actually hits.
     *
     * A standalone Node server binds 0.0.0.0, so a gate that hashed
     * `new URL(request.url)` would compute this and refuse every real client.
     * `publicRequestUrl()` exists for exactly this, and this case is why.
     */
    const socketUrl = 'http://0.0.0.0:3100/exam/8a0e1f2c-0000-4000-8000-000000000001';
    const verdict = verifySebRequest({
      url,
      hashes: { configKeyHash: sha256Hex(socketUrl + configKey) },
      keys,
      settings,
      sha256: sha256Hex,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'hash_mismatch' });
  });

  it('refuses a hash computed with yesterday’s Browser Exam Key', () => {
    const oldKey = 'd'.repeat(64);
    const verdict = verifySebRequest({
      url,
      hashes: { requestHash: sha256Hex(url + oldKey) },
      keys,
      settings,
      sha256: sha256Hex,
    });
    expect(verdict).toMatchObject({ accepted: false, reason: 'hash_mismatch' });
  });

  it('accepts it again once the new key is added alongside the old one', () => {
    const oldKey = 'd'.repeat(64);
    const verdict = verifySebRequest({
      url,
      hashes: { requestHash: sha256Hex(url + oldKey) },
      keys: { configKey, browserExamKeys: [browserExamKey, oldKey] },
      settings,
      sha256: sha256Hex,
    });
    expect(verdict).toMatchObject({ accepted: true, matched: 'browser_exam_key' });
  });
});
