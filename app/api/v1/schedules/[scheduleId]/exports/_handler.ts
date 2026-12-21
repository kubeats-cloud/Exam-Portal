import { buildScheduleExport, type ScheduleReport } from '@/lib/services/exports/schedule';
import { csvResponse } from '@/lib/services/exports/csv';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

/**
 * The body of all three per-sitting export routes (§E #10).
 *
 * One function rather than three near-identical handlers: the only thing that
 * differs between attendance, marksheet and incidents is which report to build,
 * and the session handling, the UUID check and the `no-store` CSV response are
 * the parts that must not drift between them.
 *
 * A filename segment with a dot in it (`attendance.csv`) is an ordinary literal
 * route segment in the App Router, and it is what makes the browser save the
 * file with the extension a spreadsheet opens — belt and braces beside the
 * `content-disposition` the response already carries.
 */
export async function exportHandler(
  report: ScheduleReport,
  context: { params: Promise<{ scheduleId: string }> },
): Promise<Response> {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await buildScheduleExport(session.supabase, session.profile, id, report);
  /*
    A refusal is JSON, not a CSV with the message in cell A1. The marksheet's
    release guard answers 409 and the screen renders the sentence; a browser that
    followed the link gets a readable body rather than a file called
    marksheet.csv containing an apology.
  */
  if ('error' in outcome) return failed(outcome);

  return csvResponse(outcome.export.filename, outcome.export.rows);
}
