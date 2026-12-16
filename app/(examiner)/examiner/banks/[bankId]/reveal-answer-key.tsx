'use client';

import { useState } from 'react';

/**
 * Fetches an answer key on demand.
 *
 * The key is never part of the page payload: it is not selectable from
 * question_versions at all. This calls the one authorised path,
 * /api/v1/question-versions/:id/answer-key, which goes through
 * public.get_answer_key() and is refused by Postgres for anyone who is not an
 * authoring role with access to the owning bank.
 */
export function RevealAnswerKey({ versionId }: { versionId: string }) {
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function reveal() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/question-versions/${versionId}/answer-key`);
      const payload: unknown = await response.json();

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'Could not read the answer key',
        );
        return;
      }

      const answerKey = (payload as { answerKey: unknown }).answerKey;
      setKey(JSON.stringify(answerKey));
    } catch {
      setError('Network error.');
    } finally {
      setPending(false);
    }
  }

  if (key !== null) return <code>{key}</code>;
  if (error !== null) return <span style={{ color: 'var(--danger)' }}>{error}</span>;

  return (
    <button
      className="btn btn-secondary"
      type="button"
      style={{ minHeight: '2rem', padding: '0.15rem 0.6rem', fontSize: '0.85rem' }}
      onClick={reveal}
      disabled={pending}
    >
      {pending ? 'Loading…' : 'Reveal'}
    </button>
  );
}
