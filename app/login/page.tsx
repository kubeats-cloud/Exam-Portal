import { LoginForm } from './login-form';

export const metadata = { title: 'Sign in · Exam Portal' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = params.redirectTo;
  const redirectTo = typeof raw === 'string' && raw.startsWith('/') ? raw : undefined;

  return (
    <main className="shell" style={{ maxWidth: '26rem' }}>
      <div className="topbar">
        <h1>Exam Portal</h1>
        <span className="muted">Sign in</span>
      </div>
      {/* The form is a thin client component: it collects input and posts to
          /api/v1/auth/login. No auth logic lives in the component. */}
      <LoginForm redirectTo={redirectTo} />
    </main>
  );
}
