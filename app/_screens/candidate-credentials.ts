import type { CandidateCredential } from '@/lib/contracts';
import { CREDENTIAL_CSV_HEADERS } from '@/lib/contracts';

/**
 * The credential file, formatted once (parity backlog §E #1).
 *
 * ## Why this is the one export built in the browser
 *
 * "An export is a server route, not a click handler" — the prototype port's
 * rule, and this is the exception that shows what the rule is actually about.
 * It exists because a CSV built from a page's props DRIFTS: it can show a row
 * the database no longer has, under permissions the page was rendered with
 * minutes ago.
 *
 * A temporary password is not in the database and must never be. There is no
 * table holding one, no queue carrying one and no endpoint that will tell you
 * a password you have already been given — so there is nothing here to drift
 * FROM, and a server route could not re-read it even if one existed. The
 * commit's HTTP response is the only copy that will ever exist, and this turns
 * that response into a file.
 *
 * ## Why it is a plain module
 *
 * A Client Component cannot export a function the server calls (Pass 4), and
 * the integration suite asserts the exact bytes. So the formatter lives here,
 * imports nothing but its own contract, and both sides use it.
 */

/** RFC 4180: a field containing a quote, comma or newline is quoted. */
function escape(value: string): string {
  return /[",\n\r]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value;
}

export function credentialCsvText(
  credentials: readonly CandidateCredential[],
  signInUrl: string,
): string {
  const lines = [CREDENTIAL_CSV_HEADERS.join(',')];

  for (const credential of credentials) {
    lines.push(
      [
        credential.fullName,
        credential.email,
        credential.phone,
        credential.tempPassword ?? '',
        signInUrl,
      ]
        .map((cell) => escape(String(cell ?? '')))
        .join(','),
    );
  }

  /*
    A BOM. This file is opened in Excel by a registry office, and a name with a
    diacritic in it renders as mojibake without one — the same reason the
    question import's CSV template carries one.
  */
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** A filename that sorts by when the accounts were made. */
export function credentialFileName(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/gu, '-');
  return `candidate-credentials-${stamp}.csv`;
}
