'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { EyeIcon, LockIcon, UserIcon } from '@/app/_components/icons';

/**
 * Presentation only. It posts credentials to /api/v1/auth/login, which validates
 * with Zod, signs in server-side and appends the audit event. No business logic
 * here (docs/BUILD-SPEC.md §13).
 *
 * The show/hide control on the password is `type="button"` so the form still
 * has exactly ONE submit button — which is what every E2E sign-in helper
 * clicks — and it toggles the input's own `type`, so the browser's password
 * manager and autofill behave normally.
 *
 * The reference prototype also shows a "Preview role" select above the ID
 * field. It is not here: a role is granted in `user_roles` and resolved by
 * `requireGroup()`, so a control that appeared to let somebody choose one at
 * the login screen would be describing an authorisation model this portal does
 * not have. The same reasoning retires the reference's "Forgot password?"
 * link — there is no reset route to send anyone to, and a dead link on the
 * sign-in page is worse than its absence.
 */
export function LoginForm({ redirectTo }: { redirectTo?: string | undefined }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      const response = await fetch('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, ...(redirectTo ? { redirectTo } : {}) }),
      });
      const body: unknown = await response.json();

      if (!response.ok) {
        const message =
          typeof body === 'object' && body !== null && 'error' in body
            ? String((body as { error: unknown }).error)
            : 'Sign in failed';
        setError(message);
        setPending(false);
        return;
      }

      const next =
        typeof body === 'object' && body !== null && 'redirectTo' in body
          ? String((body as { redirectTo: unknown }).redirectTo)
          : '/';
      router.replace(next);
      router.refresh();
    } catch {
      setError('Network error. Check your connection and try again.');
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {/*
        A <label> may not contain interactive content other than its own
        control, so both labels are explicit and tied by htmlFor. The icons are
        siblings inside the input shell and are decorative — the label is what
        is announced.
      */}
      <div className="auth-field">
        <label htmlFor="email">University email</label>
        <div className="input-shell">
          <span className="input-icon" aria-hidden="true">
            <UserIcon size="1.1rem" />
          </span>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
      </div>

      <div className="auth-field">
        <label htmlFor="password">Password</label>
        <div className="input-shell">
          <span className="input-icon" aria-hidden="true">
            <LockIcon size="1.1rem" />
          </span>
          <input
            id="password"
            name="password"
            type={revealed ? 'text' : 'password'}
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {/*
            type="button": the form keeps exactly one submit control — which is
            what every E2E sign-in helper clicks — and this never submits
            half-typed credentials by being pressed on a phone.
          */}
          <button
            className="input-affix"
            type="button"
            onClick={() => setRevealed((shown) => !shown)}
            aria-pressed={revealed}
            aria-controls="password"
            aria-label={revealed ? 'Hide password' : 'Show password'}
          >
            <EyeIcon size="1.1rem" />
          </button>
        </div>
      </div>

      <button
        className="btn btn-primary btn-block"
        type="submit"
        disabled={pending}
        aria-busy={pending}
      >
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
