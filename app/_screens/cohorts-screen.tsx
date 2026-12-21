import 'server-only';
import type { RoleKey, SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { hasAnyRole } from '@/lib/auth/roles';
import { listCohorts } from '@/lib/services/cohorts';
import {
  ButtonLink,
  CellStack,
  DataTable,
  InfoNote,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { CONSOLE_BASE, consoleCrumb, type ConsoleKind } from './console';
import {
  CohortMembersButton,
  CohortRowActions,
  CreateCohortPanel,
  type DirectoryEntry,
  type MemberEntry,
} from './cohort-controls';

/**
 * Cohort management (parity backlog §E #2).
 *
 * ## Why this screen exists
 *
 * `cohorts` and `cohort_members` have carried full grants and four policies
 * each since migration 0001, and `assignments` has read them on every sitting
 * since Pass 2 — but there was no create endpoint and no screen, so setting up
 * a cohort meant a developer with a psql prompt. That is the §E entry's own
 * description of itself ("the nearest thing to shovel-ready on this list") and
 * the reason it blocked staff from scheduling anything.
 *
 * ## The roles here mirror the POLICY, they do not add to it
 *
 * `cohorts_insert_staff` / `_update_staff` and `cohort_members_insert_staff` /
 * `_delete_staff` all name `super_admin`, `org_admin`, `examiner`. So does
 * `MANAGE_ROLES` below, and it is used for ONE thing: whether to render the
 * controls. A reviewer or an analyst reaching this URL gets the list — which
 * `cohorts_select_own_org` grants them org-wide — and a sentence saying who can
 * change it. Postgres refuses them either way; this is which buttons to offer,
 * not who may press them.
 *
 * Shared by the Administrator and Faculty workspaces, like every other staff
 * screen; RLS decides the rows.
 */

/** Exactly the roles the four `cohorts_*` / `cohort_members_*` write policies name. */
const MANAGE_ROLES: readonly RoleKey[] = ['super_admin', 'org_admin', 'examiner'];

export async function CohortsScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const base = CONSOLE_BASE[kind];
  const supabase = await createClient();
  const canManage = hasAnyRole(profile, MANAGE_ROLES);

  /*
    Four reads, all as the signed-in user. The membership and the directory are
    read HERE rather than in an effect on mount: this page is already reading
    these rows under the right permissions, and `router.refresh()` after a write
    re-runs it, so the screen cannot disagree with the database.
  */
  const [listed, memberships, directory, roles] = await Promise.all([
    listCohorts(supabase),
    supabase.from('cohort_members').select('cohort_id, user_id, created_at').order('created_at'),
    supabase.from('profiles').select('id, full_name, status').order('full_name').limit(500),
    supabase.from('user_roles').select('user_id, role_key'),
  ]);

  if ('error' in listed) {
    return (
      <AppShell
        title="Cohorts"
        subtitle="Eligibility groups for scheduling."
        profile={profile}
        breadcrumb={[consoleCrumb(kind)]}
        pageLabel="Cohorts"
      >
        <p className="alert" role="alert">
          {listed.error}
        </p>
      </AppShell>
    );
  }

  const cohorts = listed.cohorts;

  const studentIds = new Set(
    (roles.data ?? []).filter((row) => row.role_key === 'student').map((row) => row.user_id),
  );

  const nameById = new Map((directory.data ?? []).map((row) => [row.id, row.full_name]));

  const membersByCohort = new Map<string, MemberEntry[]>();
  for (const row of memberships.data ?? []) {
    membersByCohort.set(row.cohort_id, [
      ...(membersByCohort.get(row.cohort_id) ?? []),
      {
        userId: row.user_id,
        /* null, never the id dressed up as a name: only an org admin reads
           somebody else's profile, and an examiner seeing "a1b2c3d4" under a
           column headed Candidate would be told a falsehood about what we know. */
        fullName: nameById.get(row.user_id) ?? null,
        addedAt: row.created_at,
      },
    ]);
  }

  /*
    The CANDIDATE directory — which is empty unless the caller can read somebody
    else's profile.

    `profiles_select_own` returns the caller's own row to everyone, so an
    examiner's read comes back with exactly one entry: themselves. Passing that
    through would render a "candidate directory" containing one staff account,
    which is a control that cannot do what it appears to (the prototype port's
    rule) — and it would hide the sentence naming the role that CAN populate it.
    So the picker is empty unless a second profile came back, and the panel says
    why. Found by signing in as an examiner and opening it, not by review.
  */
  const others = (directory.data ?? []).filter((row) => row.id !== profile.id);
  const pickable: DirectoryEntry[] =
    others.length === 0
      ? []
      : (directory.data ?? []).map((row) => ({
          id: row.id,
          fullName: row.full_name,
          isStudent: studentIds.has(row.id),
          status: row.status,
        }));

  const active = cohorts.filter((cohort) => cohort.status === 'active');
  const archived = cohorts.filter((cohort) => cohort.status === 'archived');
  const enrolled = cohorts.reduce((total, cohort) => total + cohort.memberCount, 0);
  const scheduled = cohorts.filter((cohort) => cohort.assignmentCount > 0).length;

  return (
    <AppShell
      title="Cohorts"
      subtitle="Create eligibility groups and manage who is in them."
      profile={profile}
      breadcrumb={[consoleCrumb(kind), { label: 'Student management', href: `${base}/students` }]}
      pageLabel="Cohorts"
      actions={
        <ButtonLink
          href={`${base}/schedules`}
          variant="secondary"
          icon={(p) => <Icon {...p} name="calendar" />}
        >
          Schedules &amp; batches
        </ButtonLink>
      }
    >
      <StatRow>
        <StatCard
          label="Active cohorts"
          value={active.length}
          caption="Offered when scheduling"
          icon={(p) => <Icon {...p} name="users" />}
        />
        <StatCard
          label="Archived"
          value={archived.length}
          caption="Kept, not offered"
          tone={archived.length > 0 ? 'warn' : 'neutral'}
          icon={(p) => <Icon {...p} name="lock" />}
        />
        <StatCard
          label="Memberships"
          value={enrolled}
          caption="Across every cohort you can see"
          tone="info"
          icon={(p) => <Icon {...p} name="id" />}
        />
        <StatCard
          label="On a sitting"
          value={scheduled}
          caption="Assigned to at least one window"
          tone="purple"
          icon={(p) => <Icon {...p} name="calendar" />}
        />
      </StatRow>

      {canManage ? (
        <div className="spaced">
          <CreateCohortPanel />
        </div>
      ) : null}

      <div className="spaced">
        <DataTable
          title="Cohorts"
          head={['Cohort', 'Members', 'Sittings', 'Status', '']}
          empty="No cohort is visible to you yet."
          data-testid="cohort-table"
        >
          {cohorts.map((cohort) => (
            <tr key={cohort.id} data-testid={`cohort-${cohort.id}`}>
              <td>
                <CellStack
                  primary={cohort.name}
                  secondary={`created ${new Date(cohort.created_at).toISOString().slice(0, 10)}`}
                />
              </td>
              <td className="muted">{cohort.memberCount}</td>
              <td className="muted">{cohort.assignmentCount}</td>
              <td>
                <StatusBadge variant={cohort.status === 'active' ? 'success' : 'neutral'}>
                  {cohort.status}
                </StatusBadge>
              </td>
              <td>
                {canManage ? (
                  <span className="row wrap">
                    <CohortMembersButton
                      cohort={cohort}
                      members={membersByCohort.get(cohort.id) ?? []}
                      directory={pickable}
                    />
                    <CohortRowActions cohort={cohort} />
                  </span>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      </div>

      <div className="spaced">
        {canManage ? (
          <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
            A cohort is who is <strong>eligible</strong> for a sitting: assign one on{' '}
            <strong>Schedules &amp; batches</strong> and everybody in it can open that paper. Every
            change here is audited in the same transaction — <code>cohort.create</code>,{' '}
            <code>cohort.update</code>, <code>cohort.member_add</code>,{' '}
            <code>cohort.member_remove</code> — and the database decides each one through the
            policies that have governed these two tables since the first migration. There is no{' '}
            <strong>Delete</strong>: an assignment cascades from a cohort, so deleting one would
            silently un-assign every sitting it is on. Archiving retires it instead, and is
            reversible.
          </InfoNote>
        ) : (
          <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
            You can read every cohort in your organisation and change none — the four write policies
            on <code>cohorts</code> and <code>cohort_members</code> name{' '}
            <strong>super admin</strong>, <strong>organisation administrator</strong> and{' '}
            <strong>examiner</strong>. Ask one of those to create a cohort or change who is in it.
          </InfoNote>
        )}
      </div>
    </AppShell>
  );
}
