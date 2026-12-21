'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';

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
 * ## Two reference controls are deliberately absent
 *
 * The prototype shows a "Preview role" select above the ID field. A role is
 * granted in `user_roles` and resolved by `requireGroup()`, so a control that
 * appeared to let somebody choose one at the sign-in screen would be describing
 * an authorisation model this portal does not have — and the one thing a login
 * form must not misdescribe is who you are about to be.
 *
 * The same reasoning retires the reference's "Campus lab access code" button:
 * there is no lab-code grant in this portal, and a button that opens a dialog
 * which cannot sign anybody in is worse than its absence. "Forgot password?" is
 * kept, because there IS something true to say — the university IT help desk
 * handles resets — and the reference's own dialog says exactly that.
 *
 * The markup is otherwise the reference's: `.input-with-icon` with the glyph
 * absolutely positioned inside the field and the reveal button on its right
 * edge.
 */
export function LoginForm({ redirectTo }: { redirectTo?: string | undefined }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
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
      {/*
        A <label> may not contain interactive content other than its own
        control, so the password field is an element-agnostic `.field` wrapper
        holding an explicit <label> and the input shell — the reveal button then
        sits inside `.input-with-icon`, where `.password-eye` positions it over
        the field's right edge exactly as the reference does. The icons are
        decorative siblings; the label is what is announced.
      */}
      <div className="field">
        <label htmlFor="email">University email</label>
        <div className="input-with-icon">
          <Icon name="user" size={18} />
          <input
            id="email"
            name="email"
            type="email"
            placeholder="Enter your university email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
      </div>

      <div className="field">
        <label htmlFor="password">Password</label>
        <div className="input-with-icon">
          <Icon name="lock" size={18} />
          <input
            id="password"
            name="password"
            type={revealed ? 'text' : 'password'}
            placeholder="Enter your password"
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
            className="icon-btn password-eye"
            type="button"
            onClick={() => setRevealed((shown) => !shown)}
            aria-pressed={revealed}
            aria-controls="password"
            aria-label={revealed ? 'Hide password' : 'Show password'}
          >
            <Icon name="eye" size={18} />
          </button>
        </div>
      </div>

      <div className="right">
        <button className="text-link" type="button" onClick={() => setResetOpen(true)}>
          Forgot password?
        </button>
      </div>

      <button className="btn primary" type="submit" disabled={pending} aria-busy={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>

      <Modal
        title="Reset password"
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        footer={
          <button className="btn outline" type="button" onClick={() => setResetOpen(false)}>
            Close
          </button>
        }
      >
        <p>
          Password resets are handled by the university IT help desk. Contact them with your
          student or staff ID and they will issue a new one.
        </p>
      </Modal>
    </form>
  );
}
