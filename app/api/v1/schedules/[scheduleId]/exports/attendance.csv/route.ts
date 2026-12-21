import { exportHandler } from '../_handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/schedules/:id/exports/attendance.csv
 *
 * See `lib/services/exports/schedule.ts` for what this report contains and
 * `./_handler.ts` for the session, validation and response handling the three
 * reports share. RLS decides the rows; the response is `no-store`.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ scheduleId: string }> },
): Promise<Response> {
  return exportHandler('attendance', context);
}
