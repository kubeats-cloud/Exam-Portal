import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { listAuditEvents } from '@/lib/services/audit';

export const metadata = { title: 'Audit log · Exam Portal' };
export const dynamic = 'force-dynamic';

/** The append-only trail, as the org admin is permitted to see it. */
export default async function AuditPage() {
  const profile = await requireGroup('admin');
  const supabase = await createClient();
  const result = await listAuditEvents(supabase, { limit: 200 });

  return (
    <ConsoleShell title="Audit log" profile={profile}>
      <p className="muted">
        Append-only. Enforced by RLS (no update/delete policy), revoked grants, and statement-level
        triggers that reject UPDATE/DELETE/TRUNCATE even for the service role.
      </p>

      {'error' in result ? (
        <p className="alert" role="alert">
          {result.error}
        </p>
      ) : (
        <section className="card">
          <h2>{result.rows.length} events</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>id</th>
                  <th>action</th>
                  <th>entity</th>
                  <th>entity id</th>
                  <th>actor</th>
                  <th>when (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.id}</td>
                    <td>
                      <code>{row.action}</code>
                    </td>
                    <td>{row.entity}</td>
                    <td className="muted">{row.entity_id ?? '—'}</td>
                    <td className="muted">{row.actor_id ?? '—'}</td>
                    <td className="muted">{new Date(row.ts).toISOString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p>
        <Link href="/admin">← Admin console</Link>
      </p>
    </ConsoleShell>
  );
}
