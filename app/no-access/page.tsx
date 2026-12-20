import { getSessionProfile } from '@/lib/auth/session';
import { SignOutButton } from '@/app/_components/sign-out-button';
import { ExamBrandBar } from '@/app/_components/brand';

export const metadata = { title: 'No access · KU Exam360' };
export const dynamic = 'force-dynamic';

const REASONS: Record<string, string> = {
  suspended: 'This account is suspended. Contact your organisation administrator.',
  role: 'Your account has no role that grants access to a console yet.',
  /**
   * Security pass, F-04. Two different MFA refusals, because the thing to do
   * next is different: one is "finish signing in", the other is "set it up".
   */
  mfa_required:
    'This console needs your second factor. Sign in again and enter the code from your ' +
    'authenticator app.',
  mfa_enrolment_required:
    'This console requires two-factor authentication, and your account has no authenticator ' +
    'set up yet. Ask an administrator to help you enrol before signing in again.',
};

export default async function NoAccessPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const reason = typeof params.reason === 'string' ? params.reason : '';
  const profile = await getSessionProfile();

  return (
    <main className="shell" style={{ maxWidth: '34rem' }}>
      <ExamBrandBar />
      <div className="topbar">
        <h1>No access</h1>
        {profile ? <SignOutButton /> : null}
      </div>
      <section className="card">
        <p>{REASONS[reason] ?? 'You do not have access to this area.'}</p>
        {profile ? (
          <p className="muted">
            Signed in as {profile.email}
            {profile.roles.length === 0 ? ' with no role grants.' : '.'}
          </p>
        ) : null}
      </section>
    </main>
  );
}
