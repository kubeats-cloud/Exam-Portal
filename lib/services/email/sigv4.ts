import 'server-only';

import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4, for the SES provider.
 *
 * Implemented here rather than pulled in as a dependency: the AWS SDK is tens of
 * megabytes to sign one POST, and this repo already fails CI on a high-severity
 * advisory anywhere in the tree. The algorithm is small, stable and published,
 * and the pieces below are unit-tested against AWS's own worked example.
 *
 * Everything in this module is a deterministic function of its arguments,
 * including the timestamp — the caller supplies the clock, so the signature a
 * test computes today is the one it computes next year.
 */

const ALGORITHM = 'AWS4-HMAC-SHA256';

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Uint8Array | string, value: string): Buffer {
  return createHmac('sha256', key).update(value, 'utf8').digest();
}

/** `20260316T094500Z` and `20260316`, the two forms SigV4 wants. */
export function amzDates(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * The derived signing key: HMAC chained over date → region → service → the
 * literal "aws4_request", starting from "AWS4" + the secret.
 */
export function signingKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

export interface CanonicalRequest {
  method: string;
  /** Already URI-encoded path, e.g. `/v2/email/outbound-emails`. */
  path: string;
  /** Canonical query string, empty for a POST body request. */
  query: string;
  /** Lower-cased header names to values. */
  headers: Record<string, string>;
  payload: string;
}

/**
 * The canonical request string. Header names are lower-cased and sorted, values
 * are trimmed and internally whitespace-collapsed — AWS compares this byte for
 * byte, so the normalisation is part of the contract, not a tidy-up.
 */
export function canonicalRequest(request: CanonicalRequest): {
  canonical: string;
  signedHeaders: string;
} {
  const entries = Object.entries(request.headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalHeaders = entries.map(([name, value]) => `${name}:${value}\n`).join('');
  const signedHeaders = entries.map(([name]) => name).join(';');

  const canonical = [
    request.method.toUpperCase(),
    request.path,
    request.query,
    canonicalHeaders,
    signedHeaders,
    sha256Hex(request.payload),
  ].join('\n');

  return { canonical, signedHeaders };
}

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface SignOptions {
  method: string;
  host: string;
  path: string;
  query?: string;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  /** Supplied by the caller so the signature is testable. */
  now: Date;
  extraHeaders?: Record<string, string>;
}

/** Signs a request and returns the headers to send with it. */
export function signRequest(options: SignOptions): SignedRequest {
  const { amzDate, dateStamp } = amzDates(options.now);
  const query = options.query ?? '';

  const headers: Record<string, string> = {
    host: options.host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': sha256Hex(options.body),
    ...(options.sessionToken ? { 'x-amz-security-token': options.sessionToken } : {}),
    ...(options.extraHeaders ?? {}),
  };

  const { canonical, signedHeaders } = canonicalRequest({
    method: options.method,
    path: options.path,
    query,
    headers,
    payload: options.body,
  });

  const scope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonical)].join('\n');

  const signature = createHmac(
    'sha256',
    signingKey(options.secretAccessKey, dateStamp, options.region, options.service),
  )
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    url: `https://${options.host}${options.path}${query ? `?${query}` : ''}`,
    headers: {
      ...headers,
      authorization:
        `${ALGORITHM} Credential=${options.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: options.body,
  };
}
