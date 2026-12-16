import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  amzDates,
  canonicalRequest,
  sha256Hex,
  signRequest,
  signingKey,
} from '@/lib/services/email/sigv4';

/**
 * AWS Signature Version 4, checked against AWS's own published worked example.
 *
 * This matters because the SES provider is hand-rolled rather than taken from
 * the AWS SDK: the whole justification for that is that the algorithm is small,
 * published and testable. If these vectors ever stop matching, the SES provider
 * is broken and no amount of integration testing against a live endpoint would
 * tell us *where*.
 *
 * Source: "Example: Signature Calculation for the Authorization Header" —
 * a GET on iam.amazonaws.com with the documented example credentials.
 */

const EXAMPLE = {
  secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  accessKeyId: 'AKIDEXAMPLE',
  dateStamp: '20150830',
  amzDate: '20150830T123600Z',
  region: 'us-east-1',
  service: 'iam',
  /** The derived signing key, hex. */
  signingKey: 'c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9',
  canonicalHash: 'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59',
  signature: '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
};

describe('sigv4 · AWS published vectors', () => {
  it('derives the documented signing key', () => {
    const key = signingKey(EXAMPLE.secret, EXAMPLE.dateStamp, EXAMPLE.region, EXAMPLE.service);
    expect(key.toString('hex')).toBe(EXAMPLE.signingKey);
  });

  it('builds the documented canonical request', () => {
    const { canonical, signedHeaders } = canonicalRequest({
      method: 'GET',
      path: '/',
      query: 'Action=ListUsers&Version=2010-05-08',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        Host: 'iam.amazonaws.com',
        'X-Amz-Date': EXAMPLE.amzDate,
      },
      payload: '',
    });

    expect(signedHeaders).toBe('content-type;host;x-amz-date');
    expect(sha256Hex(canonical)).toBe(EXAMPLE.canonicalHash);
  });

  it('produces the documented signature', () => {
    const { canonical } = canonicalRequest({
      method: 'GET',
      path: '/',
      query: 'Action=ListUsers&Version=2010-05-08',
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        host: 'iam.amazonaws.com',
        'x-amz-date': EXAMPLE.amzDate,
      },
      payload: '',
    });

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      EXAMPLE.amzDate,
      `${EXAMPLE.dateStamp}/${EXAMPLE.region}/${EXAMPLE.service}/aws4_request`,
      sha256Hex(canonical),
    ].join('\n');

    const signature = createHmac(
      'sha256',
      signingKey(EXAMPLE.secret, EXAMPLE.dateStamp, EXAMPLE.region, EXAMPLE.service),
    )
      .update(stringToSign, 'utf8')
      .digest('hex');

    expect(signature).toBe(EXAMPLE.signature);
  });
});

describe('sigv4 · canonicalisation rules', () => {
  it('lower-cases and sorts header names', () => {
    const { signedHeaders } = canonicalRequest({
      method: 'POST',
      path: '/',
      query: '',
      headers: { 'X-Amz-Date': 'd', Host: 'h', 'Content-Type': 'c' },
      payload: '',
    });
    expect(signedHeaders).toBe('content-type;host;x-amz-date');
  });

  it('trims and collapses whitespace inside header values', () => {
    // AWS compares the canonical request byte for byte, so this is part of the
    // contract rather than a tidy-up: a stray double space changes the signature.
    const loose = canonicalRequest({
      method: 'POST',
      path: '/',
      query: '',
      headers: { host: '  h   o  ' },
      payload: '',
    });
    const tight = canonicalRequest({
      method: 'POST',
      path: '/',
      query: '',
      headers: { host: 'h o' },
      payload: '',
    });
    expect(loose.canonical).toBe(tight.canonical);
  });

  it('formats the two date forms SigV4 wants', () => {
    const { amzDate, dateStamp } = amzDates(new Date(Date.UTC(2026, 2, 16, 9, 45, 0, 123)));
    expect(amzDate).toBe('20260316T094500Z');
    expect(dateStamp).toBe('20260316');
  });
});

describe('signRequest', () => {
  const base = {
    method: 'POST',
    host: 'email.eu-west-1.amazonaws.com',
    path: '/v2/email/outbound-emails',
    body: '{"a":1}',
    region: 'eu-west-1',
    service: 'ses',
    accessKeyId: EXAMPLE.accessKeyId,
    secretAccessKey: EXAMPLE.secret,
    now: new Date(Date.UTC(2026, 2, 16, 9, 45, 0)),
  };

  it('is deterministic for a fixed clock', () => {
    // The clock is an argument precisely so this is testable: the signature a
    // test computes today is the one it computes next year.
    expect(signRequest(base).headers.authorization).toBe(
      signRequest(base).headers.authorization,
    );
  });

  it('names the credential scope and the signed headers', () => {
    const authorization = signRequest(base).headers.authorization ?? '';
    expect(authorization).toContain('AWS4-HMAC-SHA256');
    expect(authorization).toContain(`Credential=${EXAMPLE.accessKeyId}/20260316/eu-west-1/ses/aws4_request`);
    expect(authorization).toContain('SignedHeaders=');
    expect(authorization).toMatch(/Signature=[0-9a-f]{64}$/);
  });

  it('changes the signature when the body changes', () => {
    const a = signRequest(base).headers.authorization;
    const b = signRequest({ ...base, body: '{"a":2}' }).headers.authorization;
    expect(a).not.toBe(b);
  });

  it('includes a session token in the signature when one is supplied', () => {
    const signed = signRequest({ ...base, sessionToken: 'tok' });
    expect(signed.headers['x-amz-security-token']).toBe('tok');
    expect(signed.headers.authorization).toContain('x-amz-security-token');
    expect(signed.headers.authorization).not.toBe(signRequest(base).headers.authorization);
  });

  it('builds the request URL from the host and path', () => {
    expect(signRequest(base).url).toBe(
      'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails',
    );
  });
});
