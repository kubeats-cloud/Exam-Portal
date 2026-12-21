'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/** Collects a name and posts it to /api/v1/banks, which validates with Zod. */
export function CreateBankForm() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);

    try {
      const response = await fetch('/api/v1/banks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, description }),
      });
      const payload: unknown = await response.json();

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'Could not create the bank',
        );
        return;
      }

      setName('');
      setDescription('');
      router.refresh();
    } catch {
      setError('Network error. Try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="panel" onSubmit={onSubmit}>
      <h2>New bank</h2>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <label className="field" htmlFor="bank-name">
        <span>Name</span>
        <input
          id="bank-name"
          type="text"
          required
          maxLength={200}
          value={name}
          placeholder="Physics — Mechanics 2026"
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      <label className="field" htmlFor="bank-description">
        <span>
          Description <span className="muted">(optional)</span>
        </span>
        <input
          id="bank-description"
          type="text"
          maxLength={2000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      <button className="btn primary" type="submit" disabled={pending || name.trim().length === 0}>
        {pending ? 'Creating…' : 'Create bank'}
      </button>
    </form>
  );
}
