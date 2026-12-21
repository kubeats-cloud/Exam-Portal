import 'server-only';

/**
 * The staff consoles' CSV exports — the prototype's `csv()`, server side.
 *
 * ## Why these are routes and not click handlers
 *
 * The reference builds its files in the browser from its demo arrays. Doing
 * that for real would mean the download is whatever the page's props happened
 * to hold, which drifts from the database the moment anything changes. Each
 * export here re-reads under the signed-in user's own permissions, so a file
 * cannot contain a row the console could not show.
 *
 * One quoting rule, applied to every cell: `"` doubled, the whole value
 * wrapped. A title with a comma in it is the ordinary case, not the exception.
 *
 * `no-store`, always: an export of candidate or audit data is exactly the kind
 * of thing no cache may hold a copy of.
 */

function cell(value: unknown): string {
  return `"${String(value ?? '').replace(/"/gu, '""')}"`;
}

export function csvResponse(filename: string, rows: unknown[][]): Response {
  /* CRLF, which is what RFC 4180 says a CSV record ends with — and what
     spreadsheet software on Windows opens without complaint. */
  return new Response(rows.map((row) => row.map(cell).join(',')).join('\r\n'), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  });
}
