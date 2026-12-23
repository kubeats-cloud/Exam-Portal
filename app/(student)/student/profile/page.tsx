import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Card, Divider, FactRow, InfoNote, StatusBadge } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { initialsOf } from '@/app/_components/brand';
import { loadCandidateExams, notificationsFor } from '../_data';

export const metadata = { title: 'My profile' };
export const dynamic = 'force-dynamic';

/**
 * My profile — the prototype's `profile()`.
 *
 * The avatar, the name and the enrolment line, a rule, then the account facts.
 * The reference's own layout.
 *
 * ## Why the fields are read-only
 *
 * The reference's form writes a demo variable. Here, every field on this screen
 * is a fact some other system owns: `profiles.full_name` and the email come
 * from the directory or the identity provider, `user_roles` is a grant an
 * administrator makes, and cohort membership is an enrolment. A text box that
 * accepted an edit and could not save it would be worse than no text box — and
 * a candidate editing their own name on an examination record is not a feature
 * this portal should have.
 *
 * So the page shows what the portal holds and says who to ask to change it,
 * which is the honest version of the reference's screen.
 */
export default async function ProfilePage() {
  const profile = await requireGroup('student');

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  const { data: org, error: orgError } = profile.org_id
    ? await supabase.from('orgs').select('name').eq('id', profile.org_id).maybeSingle()
    : { data: null, error: null };

  const roles = [...new Set(profile.roles.map((role) => role.role_key))];

  return (
    <AppShell
      title="My profile"
      subtitle="Your account information on this examination portal."
      profile={profile}
      notifications={notificationsFor(exams)}
    >
      {orgError || exams.cohortsFailed ? (
        <p className="alert" role="alert">
          Some of your details could not be loaded. Reload the page to try again.
        </p>
      ) : null}
      <Card title="Student information">
        <div className="row">
          <div
            className="profile"
            style={{ width: 68, height: 68, fontSize: 25 }}
            aria-hidden="true"
          >
            {initialsOf(profile.full_name, profile.email)}
          </div>
          <div>
            <h2>{profile.full_name || profile.email}</h2>
            <p>
              {[org?.name, exams.cohorts.map((cohort) => cohort.name).join(' · ')]
                .filter(Boolean)
                .join(' · ') || (exams.cohortsFailed ? '' : 'No cohort assigned')}
            </p>
          </div>
        </div>

        <Divider />

        <FactRow label="Display name">{profile.full_name || '—'}</FactRow>
        <FactRow label="University email">{profile.email}</FactRow>
        <FactRow label="Institution">{org?.name ?? '—'}</FactRow>
        <div className="check-row">
          <span>Account status</span>
          <StatusBadge variant={profile.status === 'active' ? 'success' : 'warning'}>
            {profile.status}
          </StatusBadge>
        </div>
        <div className="check-row">
          <span>Portal access</span>
          <span className="row wrap">
            {roles.length === 0 ? (
              <StatusBadge>No role</StatusBadge>
            ) : (
              roles.map((role) => (
                <StatusBadge key={role} variant="info">
                  {role.replace(/_/gu, ' ')}
                </StatusBadge>
              ))
            )}
          </span>
        </div>
        <FactRow label="Cohorts">
          {exams.cohorts.length ? exams.cohorts.map((cohort) => cohort.name).join(' · ') : '—'}
        </FactRow>

        <div className="spaced">
          <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
            To correct your details, contact your examination coordinator. For a password reset,
            contact the IT help desk.
          </InfoNote>
        </div>
      </Card>
    </AppShell>
  );
}
