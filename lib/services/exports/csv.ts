import 'server-only';

/**
 * The one CSV writer.
 *
 * Lifted out of `app/_screens/csv.ts` when the per-sitting exports (§E #10)
 * needed it from `app/api/v1/…` as well: two copies of a quoting rule is how
 * two exports come to disagree about a title with a comma in it. That module
 * now re-exports this one, so every existing call site is unchanged and there
 * is a single answer to "how does this portal write a cell".
 *
 * One quoting rule, applied to every cell: `"` doubled, the whole value
 * wrapped. A title with a comma in it is the ordinary case, not the exception.
 */

function cell(value: unknown): string {
  return `"${String(value ?? '').replace(/"/gu, '""')}"`;
}

export function csvResponse(filename: string, rows: unknown[][]): Response {
  /* CRLF, which is what RFC 4180 says a CSV record ends with — and what
     spreadsheet software on Windows opens without complaint. */
  return new Response(csvText(rows), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      /* `no-store`, always: an export of candidate or audit data is exactly the
         kind of thing no cache may hold a copy of. */
      'cache-control': 'no-store',
    },
  });
}

/** The same bytes without the response wrapper — for tests and for the worker. */
export function csvText(rows: unknown[][]): string {
  return rows.map((row) => row.map(cell).join(',')).join('\r\n');
}
