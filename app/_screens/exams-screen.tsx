import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import {
  ActionLink,
  ButtonLink,
  CellStack,
  DataTable,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { canAuthor } from '@/app/_components/console-nav';
import { LoadError } from '@/app/_components/load-error';
import { CONSOLE_BASE, EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';

/**
 * Examinations — the prototype's `adminExams()`.
 *
 * `head()` with a Create examination button, then one panel: a search box
 * opposite an Export button, over a table of every exam. The reference's own
 * columns, with the two it could not have had — version count and published
 * count — because in this portal an exam is not one paper but a series of
 * frozen versions, and which one is live is the question a staff member
 * actually has.
 *
 * Shared by the Administrator and Faculty workspaces; RLS decides the rows.
 */
export async function ExamsScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const base = CONSOLE_BASE[kind];
  const supabase = await createClient();

  const { data: exams, error } = await supabase
    .from('exams')
    .select(
      `id, title, description, status, mode_key, owner_id, created_at,
       exam_versions!exam_versions_exam_id_fkey ( id, version, published_at )`,
    )
    .order('created_at', { ascending: false });

  const rows = exams ?? [];

  return (
    <AppShell
      title="Examinations"
      subtitle="Manage exam papers, delivery modes and release status."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
      actions={
        canAuthor(profile) ? (
          <ButtonLink
            href={`${base}/exams/new`}
            variant="primary"
            icon={(p) => <Icon {...p} name="plus" />}
          >
            Create examination
          </ButtonLink>
        ) : undefined
      }
    >
      {error ? <LoadError /> : null}

      <DataTable
        title="All examinations"
        search="Search exam name or description"
        toolbar={
          <ButtonLink
            href={`${base}/exams/export`}
            variant="secondary"
            icon={(p) => <Icon {...p} name="download" />}
            prefetch={false}
          >
            Export
          </ButtonLink>
        }
        head={['Examination', 'Mode', 'Versions', 'Published', 'Owner', 'Status', 'Actions']}
        empty={error ? 'Could not be loaded.' : 'No examination has been created yet.'}
      >
        {rows.map((exam) => {
          const versions = exam.exam_versions ?? [];
          const published = versions.filter((version) => version.published_at !== null);
          return (
            <tr key={exam.id} data-testid={`exam-${exam.id}`}>
              <td>
                <CellStack primary={exam.title} secondary={exam.description || undefined} />
              </td>
              <td>{exam.mode_key}</td>
              <td>{versions.length}</td>
              <td>
                {published.length > 0 ? (
                  <StatusBadge variant="success">
                    v{Math.max(...published.map((version) => version.version))}
                  </StatusBadge>
                ) : (
                  <StatusBadge>None</StatusBadge>
                )}
              </td>
              <td>{exam.owner_id === profile.id ? 'You' : exam.owner_id.slice(0, 8)}</td>
              <td>
                <StatusBadge variant={exam.status === 'published' ? 'success' : 'neutral'}>
                  {exam.status}
                </StatusBadge>
              </td>
              <td>
                <ActionLink
                  href={`${EDITOR_BASE}/exams/${exam.id}`}
                  icon={(p) => <Icon {...p} name="edit" />}
                >
                  {canAuthor(profile) ? 'Manage' : 'View'}
                </ActionLink>
              </td>
            </tr>
          );
        })}
      </DataTable>
    </AppShell>
  );
}
