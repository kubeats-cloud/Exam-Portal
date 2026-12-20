import 'server-only';

import { NextResponse } from 'next/server';
import type { ZodType, z } from 'zod';

/**
 * Thin helpers so every route handler validates its input the same way.
 * Rule (docs/BUILD-SPEC.md §13): no handler touches an unvalidated body.
 */

export type Parsed<T extends ZodType> =
  | { ok: true; data: z.infer<T> }
  | { ok: false; response: NextResponse };

export function badRequest(message: string, details?: unknown) {
  return NextResponse.json({ error: message, details: details ?? null }, { status: 400 });
}

export function unauthorized(message = 'Not authenticated') {
  return NextResponse.json({ error: message }, { status: 401 });
}

export function forbidden(message = 'Not authorised') {
  return NextResponse.json({ error: message }, { status: 403 });
}

export function serverError(message = 'Unexpected error') {
  return NextResponse.json({ error: message }, { status: 500 });
}

/** Parses a JSON body against a Zod schema. */
export async function parseJson<T extends ZodType>(
  request: Request,
  schema: T,
): Promise<Parsed<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, response: badRequest('Body must be valid JSON') };
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      response: badRequest(
        'Validation failed',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      ),
    };
  }
  return { ok: true, data: result.data };
}

/**
 * Parses a multipart form against a Zod schema, returning the validated scalar
 * fields alongside the uploaded file. The file itself is validated by the
 * service (size, extension, contents) — this only guarantees one was sent.
 */
export async function parseMultipart<T extends ZodType>(
  request: Request,
  schema: T,
  fileField = 'file',
): Promise<
  | { ok: true; data: z.infer<T>; file: { name: string; bytes: Uint8Array; type: string } }
  | { ok: false; response: NextResponse }
> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return { ok: false, response: badRequest('Body must be multipart/form-data') };
  }

  const upload = form.get(fileField);
  if (!(upload instanceof File)) {
    return { ok: false, response: badRequest(`Missing "${fileField}" upload`) };
  }

  const fields: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (key === fileField) continue;
    if (typeof value === 'string' && value !== '') fields[key] = value;
  }

  const result = schema.safeParse(fields);
  if (!result.success) {
    return {
      ok: false,
      response: badRequest(
        'Validation failed',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      ),
    };
  }

  return {
    ok: true,
    data: result.data,
    file: {
      name: upload.name,
      type: upload.type,
      bytes: new Uint8Array(await upload.arrayBuffer()),
    },
  };
}

/** Parses a query string against a Zod schema. */
export function parseQuery<T extends ZodType>(request: Request, schema: T): Parsed<T> {
  const params = Object.fromEntries(new URL(request.url).searchParams.entries());
  const result = schema.safeParse(params);
  if (!result.success) {
    return {
      ok: false,
      response: badRequest(
        'Validation failed',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      ),
    };
  }
  return { ok: true, data: result.data };
}

/**
 * Best-effort client IP, for the audit trail and the login throttle.
 *
 * VALIDATED, not merely read. `x-forwarded-for` is attacker-controlled on any
 * deployment, and both `audit_log.ip` and `integrity_events.ip` are `inet`
 * columns: a header of `not-an-ip` makes PostgREST's cast fail and the whole
 * write 400. For the audit that would lose a row; for an integrity report it
 * would be a way to stop one's own warnings being recorded at all, by sending a
 * junk header. Anything that is not an address becomes null, which those columns
 * accept and which is the honest answer.
 *
 * Deliberately a syntactic check rather than a trust decision: establishing
 * WHICH forwarded address is real is the reverse proxy's job, and a deployment
 * that does not strip the header has a bigger problem than this function.
 */
export function clientIp(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  const candidate = first && first.length > 0 ? first : request.headers.get('x-real-ip');
  return normaliseInet(candidate);
}

/**
 * The public origin this app is reachable at, most trustworthy source first.
 *
 * `APP_BASE_URL` → `x-forwarded-host`/`x-forwarded-proto` → `Host` → the request
 * URL, with the request URL LAST precisely because it is the one that is wrong in
 * production: a standalone Node server binds `0.0.0.0`, so `new URL(request.url)`
 * yields `http://0.0.0.0:3100`.
 *
 * Pass 8 learned this from a QR code no phone could open. Pass 11 makes it
 * load-bearing twice over:
 *
 *   * Safe Exam Browser hashes the URL THE BROWSER REQUESTED, so a gate that
 *     verified against the socket's idea of the URL would refuse every correctly
 *     configured client. This is the single most likely cause of "SEB refuses
 *     everybody" in a new deployment.
 *   * the OIDC `redirect_uri` must match what is registered with the identity
 *     provider, byte for byte.
 *
 * Trusting a forwarded or Host header is a smaller risk than it looks for the
 * capture link (the request comes from the candidate's own session), and a larger
 * one here — so a deployment that enforces SEB or uses SSO sets `APP_BASE_URL`
 * and the chain never reaches a header. The verification document says so in as
 * many words.
 */
export function publicOrigin(request: Request): string {
  const configured = (process.env.APP_BASE_URL ?? '').trim();
  if (configured !== '') return configured.replace(/\/+$/, '');

  const forwardedHost = request.headers.get('x-forwarded-host');
  const host = forwardedHost ?? request.headers.get('host');

  if (host && host.trim() !== '') {
    const proto =
      request.headers.get('x-forwarded-proto') ??
      new URL(request.url).protocol.replace(':', '');
    return `${proto}://${host}`;
  }

  return new URL(request.url).origin;
}

/**
 * The absolute URL the browser asked for — origin from the chain above, path and
 * query from the request itself.
 *
 * This is the string Safe Exam Browser hashed, and the string this server must
 * hash to match it.
 */
export function publicRequestUrl(request: Request): string {
  const url = new URL(request.url);
  return `${publicOrigin(request)}${url.pathname}${url.search}`;
}

/** An IPv4 or IPv6 literal, or null. Strips the `[...]` and `%zone` forms. */
export function normaliseInet(value: string | null | undefined): string | null {
  if (!value) return null;

  let address = value.trim();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  // An IPv4 address with a port; IPv6 never bare-colons a port, hence the count.
  if ((address.match(/:/g)?.length ?? 0) === 1 && address.includes('.')) {
    address = address.split(':')[0] ?? '';
  }
  // A link-local zone index is not part of the address.
  const zone = address.indexOf('%');
  if (zone > 0) address = address.slice(0, zone);

  if (address.length === 0 || address.length > 45) return null;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (ipv4) {
    return ipv4.slice(1).every((part) => Number(part) <= 255 && !/^0\d/.test(part))
      ? address
      : null;
  }

  // IPv6: hex groups, at most one `::`, optionally ending in an IPv4 tail.
  if (!/^[0-9a-fA-F:.]+$/.test(address)) return null;
  if ((address.match(/::/g)?.length ?? 0) > 1) return null;
  if (!address.includes(':')) return null;

  const groups = address.split(':');
  if (groups.length > 8) return null;
  for (const group of groups) {
    if (group === '') continue;
    if (group.includes('.')) {
      if (normaliseInet(group) === null) return null;
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
  }

  return address;
}
