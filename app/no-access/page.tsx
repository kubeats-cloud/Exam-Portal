import { getSessionProfile } from '@/lib/auth/session';
import { SignOutButton } from '@/app/_components/sign-out-button';

export const metadata = { title: 'No access · Exam Portal' };
export const dynamic = 'force-dynamic';

const REASONS: Record<string, string> = {
  suspended: 'This account is suspended. Contact your organisation administrator.',
  role: 'Your account has no role that grants access to a console yet.',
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
