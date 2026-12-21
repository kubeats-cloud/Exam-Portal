import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { listAuditEvents } from '@/lib/services/audit';
import { ButtonLink, CellStack, DataTable, InfoNote, StatusBadge } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';

export const metadata = { title: 'Audit logs' };
export const dynamic = 'force-dynamic';

/**
 * Audit logs — the prototype's `audit()`.
 *
 * `head()` with an Export button, then one panel: a search box over the event
 * table. The reference's own layout.
 *
 * The trail is append-only, and that is enforced four ways: no UPDATE or DELETE
 * policy, revoked grants, statement-level triggers that reject UPDATE, DELETE
 * and TRUNCATE even for the service role, and no foreign key out of it that
 * could be made to cascade.
 */
export default async function AuditPage() {
  const profile = await requireGroup('admin');
  const supabase = await createClient();
  const result = await listAuditEvents(supabase, { limit: 200 });

  const rows = 'rows' in result ? result.rows : [];

  return (
    <AppShell
      title="Audit logs"
      subtitle="Review administrative and session activity."
      profile={profile}
      breadcrumb={[{ label: 'Overview', href: '/admin' }]}
      actions={
        <ButtonLink
          href="/admin/audit/export"
          variant="secondary"
          icon={(p) => <Icon {...p} name="download" />}
          prefetch={false}
        >
          Export audit
        </ButtonLink>
      }
    >
      {'error' in result ? (
        <p className="alert" role="alert">
          {result.error}
        </p>
      ) : (
        <DataTable
          title={`Event log · ${rows.length} events`}
          search="Search action, entity or actor"
          head={['Timestamp (UTC)', 'Action', 'Entity', 'Entity id', 'Actor']}
          empty="Nothing has been recorded yet."
        >
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <CellStack
                  primary={new Date(row.ts).toISOString().slice(0, 19).replace('T', ' ')}
                  secondary={`#${row.id}`}
                />
              </td>
              <td>
                <StatusBadge variant="info">{row.action}</StatusBadge>
              </td>
              <td>{row.entity}</td>
              <td className="muted">{row.entity_id ?? '—'}</td>
              <td className="muted">{row.actor_id ?? '—'}</td>
            </tr>
          ))}
        </DataTable>
      )}

      <div className="spaced">
        <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
          Append-only, enforced four ways: no UPDATE or DELETE policy, revoked grants,
          statement-level triggers that reject UPDATE, DELETE and TRUNCATE even for the service
          role, and no foreign key out of this table that a cascade could travel along. An action
          missing from the audit vocabulary is silently not audited, so a new one is added to the
          enum in the same commit as the code that emits it.
        </InfoNote>
      </div>
    </AppShell>
  );
}
