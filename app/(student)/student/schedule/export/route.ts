import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { loadCandidateExams } from '../../_data';

export const dynamic = 'force-dynamic';

/**
 * The candidate's own schedule, as CSV — the prototype's `csv()` button, server
 * side.
 *
 * ## Why this is a route and not a click handler
 *
 * The reference builds the file in the browser from its demo array. Doing that
 * for real would mean the download is whatever the page's props happened to
 * hold, which drifts from the database the moment anything changes. This reads
 * the same rows the table reads, under the same RLS policy — `requireGroup`
 * resolves the session and `schedules_select_assigned` filters — so the file
 * cannot contain a sitting the candidate cannot see.
 *
 * One quoting rule, applied to every cell: `"` doubled, the whole value
 * wrapped. A title with a comma in it is the ordinary case, not the exception.
 */
function csvCell(value: unknown): string {
  return `"${String(value ?? '').replace(/"/gu, '""')}"`;
}

export async function GET(): Promise<Response> {
  const profile = await requireGroup('student');

  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  if (exams.error) return new Response(exams.error, { status: 503 });

  const header = ['Examination', 'Code', 'Sitting', 'Date', 'Time', 'Timezone', 'Duration (min)', 'Mode'];
  const lines = [
    header.map(csvCell).join(','),
    ...exams.rows.map((row) =>
      [
        row.title,
        row.code,
        row.sessionName,
        row.opensDate,
        row.opensTime,
        row.timezone,
        row.durationMin || '',
        row.delivery,
      ]
        .map(csvCell)
        .join(','),
    ),
  ];

  return new Response(lines.join('\r\n'), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="exam-schedule.csv"',
      /* A timetable is personal data; no cache may hold a copy of it. */
      'cache-control': 'no-store',
    },
  });
}
