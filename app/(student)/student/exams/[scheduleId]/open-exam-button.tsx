'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { canOpen, openLabel, type WindowState } from '../../open-label';

/**
 * "Start readiness checks" — the way into an examination.
 *
 * It posts to POST /me/exams/:scheduleId/attempt, which returns the pre-created
 * attempt or builds one on the spot, then navigates to the runner. That is the
 * §6 guarantee in the UI: a candidate assigned after pre-create ran still gets
 * in.
 *
 * It decides nothing. `windowState` is the SERVER's verdict on the window, used to
 * disable a button that could not work; the endpoint re-checks, and
 * `start_attempt()` in Postgres re-checks again. The selector
 * `open-<scheduleId>` is unchanged from Pass 3, so every E2E spec that drives
 * this still resolves.
 */
export function OpenExamButton({
  scheduleId,
  windowState,
  inProgress,
}: {
  scheduleId: string;
  windowState: WindowState;
  inProgress: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setBusy(true);
    setError(null);

    try {
      const response = await fetch(`/api/v1/me/exams/${scheduleId}/attempt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'Could not open this examination',
        );
        return;
      }

      const attemptId = (payload as { attemptId?: string }).attemptId;
      if (attemptId) router.push(`/exam/${attemptId}`);
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}
      <button
        className="btn primary"
        type="button"
        disabled={busy || !canOpen(windowState, inProgress)}
        aria-busy={busy}
        onClick={() => void go()}
        data-testid={`open-${scheduleId}`}
      >
        <Icon name="shield" size={17} />
        {busy ? 'Opening…' : openLabel(windowState, inProgress)}
      </button>
    </>
  );
}
