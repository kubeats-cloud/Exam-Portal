import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { provisioningScope } from '@/lib/services/candidates';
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
import { initialsOf } from '@/app/_components/brand';
import { CONSOLE_BASE, consoleCrumb, type ConsoleKind } from './console';
import { RoleGrantButton } from './role-grant';
import { AddCandidateButton } from './add-candidate';
import { BulkCandidatesButton } from './bulk-candidates';

/**
 * Student management — the prototype's `students()`.
 *
 * `head()`, then one panel: a search box opposite an Export button, over the
 * directory. The reference's own layout.
 *
 * ## Add candidate, and why it exists now (parity backlog §E #1)
 *
 * This screen used to say there was deliberately no Add button: a student here
 * is an AUTH USER with a role grant, so creating one means provisioning an
 * account, and that happened through the university directory or on first SSO
 * sign-in. That reasoning holds for a university's own students and does not
 * cover the case the portal is actually asked to serve — an EXTERNAL candidate
 * sitting an entrance or a certification paper, with no university address, who
 * will never appear in the directory or at the identity provider. Enrolling one
 * meant a developer and a SQL console.
 *
 * So there are two controls now, and they create CANDIDATES and nothing else:
 * one role, `student`, on one scope, the administrator's own organisation, with
 * the role key a literal inside `provision_candidate()` rather than a parameter
 * either control could set. Making somebody an examiner stays on the Roles
 * control in the table below, where it records its reason — the explicit half
 * of Pass 11's "an explicit admin action or a verified IdP group claim".
 *
 * The rest of the screen is unchanged and is what an administrator mostly does
 * here: CHECK who is enrolled, which cohort they are in and whether their
 * account is active.
 */
export async function StudentsScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const supabase = await createClient();

  /* RLS returns the organisation's profiles and nothing else. */
  const { data: profiles } = await supabase
    .from('profiles')
    .select('id, full_name, status, created_at')
    .order('full_name')
    .limit(500);

  const { data: roles } = await supabase.from('user_roles').select('user_id, role_key');

  const { data: memberships } = await supabase
    .from('cohort_members')
    .select('user_id, cohort_id, cohorts(name)');

  const { data: cohorts } = await supabase.from('cohorts').select('id, name').order('name');

  /*
    May this caller provision, and into which organisation?

    Asked of the DATABASE rather than inferred from the console that is
    rendering. `candidate_provisioning_scope()` is the same function the create
    path calls before anything is made, so the buttons appear exactly when they
    would work — an administrator with no organisation attached gets the
    refusal here, on a quiet screen, instead of discovering it with a roster of
    two hundred names open.

    It returns a FAILURE rather than throwing, which is what lets this screen
    stay shared: an examiner reaching it reads the directory as before and is
    offered nothing they cannot do.
  */
  const scope = await provisioningScope(supabase);
  const canProvision = kind === 'admin' && !('error' in scope);
  const orgName = 'error' in scope ? '' : scope.scope.orgName;

  const rolesByUser = new Map<string, string[]>();
  for (const row of roles ?? []) {
    rolesByUser.set(row.user_id, [...(rolesByUser.get(row.user_id) ?? []), row.role_key]);
  }

  const cohortsByUser = new Map<string, string[]>();
  for (const row of memberships ?? []) {
    const cohort = row.cohorts as unknown as { name: string } | null;
    cohortsByUser.set(row.user_id, [
      ...(cohortsByUser.get(row.user_id) ?? []),
      cohort?.name ?? row.cohort_id,
    ]);
  }

  const rows = profiles ?? [];
  const students = rows.filter((row) => (rolesByUser.get(row.id) ?? []).includes('student'));
  const staff = rows.filter((row) =>
    (rolesByUser.get(row.id) ?? []).some((role) => role !== 'student'),
  );
  const suspended = rows.filter((row) => row.status !== 'active');

  return (
    <AppShell
      title="Student management"
      subtitle="Manage candidate rosters and examination eligibility."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
      actions={
        <>
          {/*
            §E #1. Two controls, both creating CANDIDATES only — see the module
            header. They are offered when `candidate_provisioning_scope()` says
            this caller may use them, which is the same predicate the create
            path re-checks; `provision_candidate()` refuses regardless, so this
            is which button to OFFER and never who may press it.
          */}
          {canProvision ? (
            <>
              <AddCandidateButton orgName={orgName} />
              <BulkCandidatesButton orgName={orgName} />
            </>
          ) : null}
          {/*
            Cohort management (§E #2). The Cohorts tile below counts them and,
            until this screen existed, there was nowhere to go from it: a cohort
            could only be created in SQL.
          */}
          <ButtonLink
            href={`${CONSOLE_BASE[kind]}/cohorts`}
            variant="secondary"
            icon={(p) => <Icon {...p} name="id" />}
          >
            Manage cohorts
          </ButtonLink>
          <ButtonLink
            href="/admin/students/export"
            variant="secondary"
            icon={(p) => <Icon {...p} name="download" />}
            prefetch={false}
          >
            Export roster
          </ButtonLink>
        </>
      }
    >
      <StatRow>
        <StatCard
          label="Candidates"
          value={students.length}
          caption="Holding the student role"
          icon={(p) => <Icon {...p} name="users" />}
        />
        <StatCard
          label="Staff accounts"
          value={staff.length}
          caption="Examiner, invigilator, grader, admin"
          tone="info"
          icon={(p) => <Icon {...p} name="shield" />}
        />
        <StatCard
          label="Cohorts"
          value={(cohorts ?? []).length}
          caption="Eligibility groups"
          tone="purple"
          icon={(p) => <Icon {...p} name="id" />}
        />
        <StatCard
          label="Not active"
          value={suspended.length}
          caption="Suspended or pending"
          tone={suspended.length > 0 ? 'warn' : 'neutral'}
          icon={(p) => <Icon {...p} name="alert" />}
        />
      </StatRow>

      <div className="spaced">
        <DataTable
          title="Candidate directory"
          search="Search name or cohort"
          head={['Candidate', 'Roles', 'Cohorts', 'Status', '']}
          empty="No profile is visible to you."
        >
          {rows.map((row) => {
            const held = rolesByUser.get(row.id) ?? [];
            const inCohorts = cohortsByUser.get(row.id) ?? [];
            return (
              <tr key={row.id} data-testid={`person-${row.id}`}>
                <td>
                  <div className="row">
                    <div className="profile" aria-hidden="true">
                      {initialsOf(row.full_name, row.id)}
                    </div>
                    <CellStack
                      primary={row.full_name || 'Unnamed'}
                      secondary={row.id.slice(0, 8)}
                    />
                  </div>
                </td>
                <td>
                  <span className="row wrap">
                    {held.length === 0 ? (
                      <StatusBadge>No role</StatusBadge>
                    ) : (
                      held.map((role) => (
                        <StatusBadge key={role} variant={role === 'student' ? 'info' : 'warning'}>
                          {role.replace(/_/gu, ' ')}
                        </StatusBadge>
                      ))
                    )}
                  </span>
                </td>
                <td className="muted">{inCohorts.join(' · ') || '—'}</td>
                <td>
                  <StatusBadge variant={row.status === 'active' ? 'success' : 'warning'}>
                    {row.status}
                  </StatusBadge>
                </td>
                <td>
                  {/*
                    Only an administrator may change a grant, and the console
                    this screen is shared with decides which one is rendering.
                    `grant_user_role()` re-checks regardless — this is which
                    button to OFFER, not who may press it.
                  */}
                  {kind === 'admin' ? (
                    <RoleGrantButton
                      userId={row.id}
                      personName={row.full_name || 'this account'}
                      held={held}
                    />
                  ) : null}
                </td>
              </tr>
            );
          })}
        </DataTable>
      </div>

      <div className="spaced">
        <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
          A university&rsquo;s own students are provisioned by the directory or on first
          institutional sign-in, and that is still the path to prefer.{' '}
          <strong>Add candidate</strong> and <strong>Bulk import candidates</strong> are for the
          case that model does not cover: an <strong>external candidate</strong> with no
          institutional address, sitting an entrance or a certification paper. Both create an
          account holding the <code>student</code> role on this organisation and nothing else —
          the role key is fixed inside the server function, so neither control has a field an
          elevation could travel in — and every creation is audited with the administrator who
          asked for it. An address that already has an account is <strong>reported and left
          alone</strong>, never overwritten. What <strong>Roles</strong> changes is an existing
          account&rsquo;s portal access: a grant in <code>user_roles</code>, scoped to this
          organisation, with its reason, and audited in the same transaction. Claim-based
          elevation through the identity provider can never produce <code>super_admin</code> or a
          global scope, refused at four layers; those two come only from an explicit act here.
        </InfoNote>
      </div>
    </AppShell>
  );
}
