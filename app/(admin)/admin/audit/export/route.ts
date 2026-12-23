import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { csvResponse } from '@/app/_screens/csv';

export const dynamic = 'force-dynamic';

/** The latest events in one file, read in pages. */
const MAX_EVENTS = 1000;
const PAGE = 200;

/**
 * The latest events of the audit trail, as CSV. Append-only in the database; a
 * read here changes nothing.
 *
 * Paged on the id, so an event written during the export cannot repeat a row.
 */
export async function GET(): Promise<Response> {
  await requireGroup('admin');
  const supabase = await createClient();

  const events: Array<{
    id: number;
    actor_id: string | null;
    action: string;
    entity: string;
    entity_id: string | null;
    ts: string;
  }> = [];

  while (events.length < MAX_EVENTS) {
    let page = supabase
      .from('audit_log')
      .select('id, actor_id, action, entity, entity_id, ts')
      .order('id', { ascending: false })
      .limit(PAGE);
    const last = events.at(-1);
    if (last) page = page.lt('id', last.id);

    const { data, error } = await page;
    if (error) {
      return new Response('The audit log could not be read. Try again.', { status: 500 });
    }
    events.push(...data);
    if (data.length < PAGE) break;
  }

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
