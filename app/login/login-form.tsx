'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Presentation only. It posts credentials to /api/v1/auth/login, which validates
 * with Zod, signs in server-side and appends the audit event. No business logic
 * here (docs/BUILD-SPEC.md §13).
 */
export function LoginForm({ redirectTo }: { redirectTo?: string | undefined }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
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
    <form className="card" onSubmit={onSubmit} noValidate>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <label className="field" htmlFor="email">
        <span>Email</span>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>

      <label className="field" htmlFor="password">
        <span>Password</span>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>

      <button className="btn" type="submit" disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
