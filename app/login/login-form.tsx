'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Presentation only. It posts credentials to /api/v1/auth/login, which validates
 * with Zod, signs in server-side and appends the audit event. No business logic
 * here (docs/BUILD-SPEC.md §13).
 *
 * Pass 14 restyled it and added the show/hide control on the password. That
 * control is `type="button"` so the form still has exactly ONE submit button —
 * which is what every E2E sign-in helper clicks — and it toggles the input's
 * own `type`, so the browser's password manager and autofill behave normally.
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

      <label className="field" htmlFor="email">
        <span>University email</span>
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

      {/*
        Not a wrapping <label> like the field above it: a <label> may not
        contain interactive content other than the control it labels, and the
        show/hide button is interactive. So the label is explicit, tied by
        htmlFor, and the button is a sibling.
      */}
      <div className="field">
        <label htmlFor="password">
          <span>Password</span>
        </label>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'stretch' }}>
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
            className="btn btn-secondary"
            type="button"
            onClick={() => setRevealed((shown) => !shown)}
            aria-pressed={revealed}
            aria-controls="password"
            style={{ flex: 'none', minWidth: '3.5rem' }}
          >
            {revealed ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>

      <button className="btn btn-block" type="submit" disabled={pending} aria-busy={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
