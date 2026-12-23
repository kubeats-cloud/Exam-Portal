import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import {
  ActionLink,
  ButtonLink,
  CellStack,
  DataTable,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { canAuthor } from '@/app/_components/console-nav';
import { LoadError } from '@/app/_components/load-error';
import { CreateBankForm } from '@/app/(examiner)/examiner/banks/create-bank-form';
import { CONSOLE_BASE, EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';

/**
 * Question bank — the prototype's `questionBank()`.
 *
 * `head()` with Import and Add buttons, four metric tiles, then one panel: a
 * search box opposite an Export button, over the table. The reference's own
 * layout.
 *
 * ## The tiles count banks, not question types
 *
 * The reference's four tiles are Total · Image questions · Handwritten ·
 * Descriptive, counted over its ten demo questions. This portal has eleven
 * question TYPES and banks that can hold thousands, and counting every type on
 * a list page would be a full scan per render to fill four numbers. So the tiles
 * count what this screen is actually a list of — banks, questions, the ones
 * still in draft — and the per-type breakdown lives inside a bank, where the
 * rows are already loaded.
 *
 * Shared by the Administrator and Faculty workspaces; RLS decides the rows.
 */
export async function BanksScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const base = CONSOLE_BASE[kind];
  const supabase = await createClient();

  /* Every figure is counted by the database. Reading the rows and counting them
     here stops at PostgREST's 1,000-row cap. The per-bank counts are a read of
     their own so that a failure shows "—" and never empties the list. */
  const [{ data: banks, error }, { data: counted }, { count: total }, { count: drafts }] =
    await Promise.all([
      supabase
        .from('question_banks')
        .select('id, name, description, owner_id, status, created_at')
        .order('name'),
      supabase.from('question_banks').select('id, questions(count)').order('name'),
      supabase.from('questions').select('id', { count: 'exact', head: true }),
      supabase
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'draft'),
    ]);

  const counts = new Map((counted ?? []).map((bank) => [bank.id, bank.questions[0]?.count]));

  const rows = banks ?? [];
  const mayEdit = canAuthor(profile);

  return (
    <AppShell
      title="Question bank"
      subtitle="Create, review and manage versioned assessment content."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
      actions={
        mayEdit ? (
          <>
            <ButtonLink
              href={`${base}/import`}
              variant="secondary"
              icon={(p) => <Icon {...p} name="upload" />}
            >
              Import questions
            </ButtonLink>
            {/* Only when there is no doubt which bank it means; every row has its own Add. */}
            {rows.length === 1 && rows[0] ? (
              <ButtonLink
                href={`${EDITOR_BASE}/banks/${rows[0].id}/new`}
                variant="primary"
                icon={(p) => <Icon {...p} name="plus" />}
              >
                Add question
              </ButtonLink>
            ) : null}
          </>
        ) : undefined
      }
    >
      {error ? <LoadError /> : null}

      <StatRow>
        <StatCard
          label="Question banks"
          value={error ? '—' : String(rows.length).padStart(2, '0')}
          caption="Visible to you"
          icon={(p) => <Icon {...p} name="book" />}
        />
        <StatCard
          label="Total questions"
          value={total ?? '—'}
          caption="Across every bank"
          tone="info"
          icon={(p) => <Icon {...p} name="file" />}
        />
        <StatCard
          label="Draft questions"
          value={drafts ?? '—'}
          caption="Not yet published"
          tone="warn"
          icon={(p) => <Icon {...p} name="edit" />}
        />
        <StatCard
          label="Largest bank"
          value={counted ? Math.max(0, ...[...counts.values()].map((count) => count ?? 0)) : '—'}
          caption="Questions in one bank"
          tone="purple"
          icon={(p) => <Icon {...p} name="chart" />}
        />
      </StatRow>

      <div className="spaced">
        <DataTable
          title="All question banks"
          search="Search bank name"
          head={['Bank', 'Questions', 'Status', 'Owner', 'Actions']}
          empty={
            error
              ? 'Could not be loaded.'
              : mayEdit
                ? 'No bank yet. Create one below, then import or author questions into it.'
                : 'No bank yet.'
          }
        >
          {rows.map((bank) => (
            <tr key={bank.id} data-testid={`bank-${bank.id}`}>
              <td>
                <CellStack primary={bank.name} secondary={bank.description || undefined} />
              </td>
              <td>{counts.get(bank.id) ?? '—'}</td>
              <td>
                <StatusBadge variant={bank.status === 'active' ? 'success' : 'neutral'}>
                  {bank.status}
                </StatusBadge>
              </td>
              <td>{bank.owner_id === profile.id ? 'You' : bank.owner_id.slice(0, 8)}</td>
              <td>
                <div className="row">
                  <ActionLink
                    href={`${EDITOR_BASE}/banks/${bank.id}`}
                    icon={(p) => <Icon {...p} name="eye" />}
                  >
                    Browse
                  </ActionLink>
                  {mayEdit ? (
                    <ActionLink
                      href={`${EDITOR_BASE}/banks/${bank.id}/new`}
                      icon={(p) => <Icon {...p} name="plus" />}
                    >
                      Add
                    </ActionLink>
                  ) : null}
                </div>
              </td>
            </tr>
          ))}
        </DataTable>
      </div>

      {mayEdit ? (
        <div className="spaced">
          <CreateBankForm />
        </div>
      ) : null}
    </AppShell>
  );
}
