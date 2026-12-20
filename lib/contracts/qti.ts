import { z } from 'zod';

/**
 * QTI 2.1 export contracts (Pass 13).
 *
 * The IMPORT side needs no new contracts: a QTI package is staged, reviewed and
 * committed through the Pass 6 schemas (`CreateImportDraftInput`,
 * `SaveDraftRowsInput`, `CommitDraftInput`), which is the point of it being a
 * third SOURCE rather than a third path. What is new here is the handful of
 * query parameters the two export endpoints accept, and the shape they report
 * back when the download is summarised on screen.
 */

/**
 * Query of GET /api/v1/banks/:bankId/qti-export.
 *
 * `includeRetired` is spelled as the two literal strings rather than coerced,
 * because `z.coerce.boolean()` reads "false" as TRUE — every non-empty string is
 * truthy — and a flag that silently means its opposite is worse than no flag.
 */
export const QtiBankExportQuery = z
  .object({
    includeRetired: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  })
  .strict();
export type QtiBankExportQuery = z.infer<typeof QtiBankExportQuery>;

/** What an export turned out to contain. Rendered beside the download button. */
export const QtiExportSummary = z.object({
  items: z.number().int().nonnegative(),
  skipped: z.array(z.object({ title: z.string(), reason: z.string() })),
  lossy: z.array(z.string()),
  truncated: z.boolean(),
});
export type QtiExportSummary = z.infer<typeof QtiExportSummary>;

/**
 * Header the export routes answer with, so a caller that cannot read the zip —
 * the staff console's fetch, a script — still learns what was left out.
 *
 * The summary travels in a header rather than in the body because the body is
 * the file. A download that silently omitted three questions, with the reason
 * only in a README inside the zip, would be exactly the hidden loss this pass
 * is supposed to avoid.
 */
export const QTI_SUMMARY_HEADER = 'x-qti-export-summary';
