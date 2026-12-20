import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { listAuditEvents } from '@/lib/services/audit';

export const metadata = { title: 'Admin · KU Exam360' };
export const dynamic = 'force-dynamic';

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('admin');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;

  // Reads run as the signed-in admin, so these counts are exactly what RLS
  // permits — no service-role client anywhere on this page.
  const supabase = await createClient();
  const [{ data: org }, { count: memberCount }, { data: cohorts }, audit] = await Promise.all([
    profile.org_id
      ? supabase.from('orgs').select('id, name, slug, status').eq('id', profile.org_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase.from('profiles').select('id', { count: 'exact', head: true }),
    supabase.from('cohorts').select('id, name, created_at').order('name'),
    listAuditEvents(supabase, { limit: 10 }),
  ]);

  const auditRows = 'rows' in audit ? audit.rows : [];

  return (
    <ConsoleShell
      title="Admin console"
      subtitle="Organisation, people and the audit trail."
      profile={profile}
      denied={denied}
    >
      {/*
        Pass 14. Tiles over the numbers this page ALREADY reads — the visible
        profile count, the cohorts and the audit rows. No new query was added to
        fill a tile: a dashboard figure that costs an extra round trip on every
        load is a design decision with an operational price, and this pass is
        not where that is spent.
      */}
      <div className="tiles">
        <div className="tile" data-tone="accent">
          <span className="tile-icon" aria-hidden="true">
            👥
          </span>
          <span className="tile-value">{memberCount ?? 0}</span>
          <span className="tile-label">Visible profiles</span>
        </div>
        <div className="tile" data-tone="info">
          <span className="tile-icon" aria-hidden="true">
            🎓
          </span>
          <span className="tile-value">{cohorts?.length ?? 0}</span>
          <span className="tile-label">Cohorts</span>
        </div>
        <div className="tile" data-tone="ok">
          <span className="tile-icon" aria-hidden="true">
            🗒
          </span>
          <span className="tile-value">{auditRows.length}</span>
          <span className="tile-label">Recent audit events</span>
        </div>
      </div>

      <section className="card">
        <h2>Organisation</h2>
        {org ? (
          <p>
            <strong>{org.name}</strong> <span className="muted">({org.slug})</span>
            <br />
            <span className="muted">
              {memberCount ?? 0} visible profiles · status {org.status}
            </span>
          </p>
        ) : (
          <p className="muted">No organisation is attached to this profile.</p>
        )}
      </section>

      <section className="card">
        <h2>Cohorts</h2>
        {cohorts && cohorts.length > 0 ? (
          <ul>
            {cohorts.map((cohort) => (
              <li key={cohort.id}>{cohort.name}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">No cohorts yet. Run <code>npm run db:seed</code>.</p>
        )}
      </section>

      <section className="card">
        <h2>Recent audit events</h2>
        {auditRows.length > 0 ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>id</th>
                  <th>action</th>
                  <th>entity</th>
                  <th>when</th>
                </tr>
              </thead>
              <tbody>
                {auditRows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.id}</td>
                    <td>
                      <code>{row.action}</code>
                    </td>
                    <td>{row.entity}</td>
                    <td className="muted">{new Date(row.ts).toISOString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Nothing recorded yet.</p>
        )}
        <p style={{ marginBottom: 0 }}>
          <Link href="/admin/audit">Full audit log →</Link>
        </p>
      </section>

      <section className="card">
        <h2>Question bank</h2>
        <p>
          <Link href="/examiner/banks">Question banks →</Link>
          <br />
          <Link href="/examiner/import">Import questions from XLSX →</Link>
          <br />
          <Link href="/examiner/exams">Exams →</Link>
          <br />
          <Link href="/examiner/schedules">Schedules →</Link>
        </p>
      </section>
    </ConsoleShell>
  );
}
