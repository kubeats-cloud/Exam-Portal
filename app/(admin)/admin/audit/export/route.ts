import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { listAuditEvents } from '@/lib/services/audit';
import { csvResponse } from '@/app/_screens/csv';

export const dynamic = 'force-dynamic';

/** The audit trail, as CSV. Append-only in the database; a read here changes nothing. */
export async function GET(): Promise<Response> {
  await requireGroup('admin');
  const supabase = await createClient();
  const result = await listAuditEvents(supabase, { limit: 1000 });
  const events = 'rows' in result ? result.rows : [];

  const rows: unknown[][] = [
    ['Id', 'Timestamp (UTC)', 'Action', 'Entity', 'Entity id', 'Actor'],
    ...events.map((row) => [
      row.id,
      new Date(row.ts).toISOString(),
      row.action,
      row.entity,
      row.entity_id ?? '',
      row.actor_id ?? '',
    ]),
  ];

  return csvResponse('audit-log.csv', rows);
}
