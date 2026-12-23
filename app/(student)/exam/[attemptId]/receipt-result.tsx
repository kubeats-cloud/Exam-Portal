'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { AttemptResultView } from '@/lib/contracts';
import { HeldResult, ReleasedResult } from '@/app/_components/result-view';

/**
 * The score on the receipt (docs/BUILD-SPEC.md §11, first delivery channel).
 *
 * The receipt is the first thing a candidate sees after submitting, so it is
 * also where they first ask "what did I get?". For most exams the honest answer
 * at that moment is "not yet", and this says so, with the expected time where
 * one exists.
 *
 * It polls, slowly, because the answer can change while the tab is open: an
 * `instant` exam releases as soon as grading finishes — a second or two later —
 * and a candidate who submits at the very end of the window sees the automatic
 * release happen. Polling stops the moment the result is released, and after
 * ten minutes regardless; this is a receipt, not a dashboard.
 *
 * It decides nothing. `{ released: false }` from the server carries no score
 * field at all, so there is no number here to leak.
 */

const POLL_MS = 15_000;
const MAX_POLL_MS = 10 * 60 * 1000;

export function ReceiptResult({ attemptId, timezone }: { attemptId: string; timezone: string }) {
  const [view, setView] = useState<AttemptResultView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();

    const poll = async () => {
      try {
        const response = await fetch(`/api/v1/attempts/${attemptId}/result`, {
          cache: 'no-store',
        });
        if (!response.ok) throw new Error(`result status ${response.status}`);

        const payload = (await response.json()) as AttemptResultView;
        if (cancelled) return;

        setView(payload);
        setFailed(false);

        // Released is terminal; so is giving up after ten minutes.
        if (payload.released) return;
        if (Date.now() - startedAt > MAX_POLL_MS) return;

        timer = setTimeout(() => void poll(), POLL_MS);
      } catch {
        if (cancelled) return;
        setFailed(true);
        // One dropped request is not a reason to stop looking.
        if (Date.now() - startedAt <= MAX_POLL_MS) {
          timer = setTimeout(() => void poll(), POLL_MS);
        }
      }
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [attemptId]);

  if (failed && view === null) {
    return (
      <p className="muted" data-testid="receipt-result-unavailable">
        Your result status could not be loaded. Your submission is safe — check{' '}
        <Link href="/student/results">My results</Link> later.
      </p>
    );
  }

  if (view === null) {
    return (
      <p className="muted" data-testid="receipt-result-loading">
        Checking your result…
      </p>
    );
  }

  if (!view.released) {
    return (
      <div data-testid="receipt-result">
        <HeldResult
          expectedAt={view.expectedAt}
          timezone={timezone}
          message={view.message}
        />
      </div>
    );
  }

  return (
    <div data-testid="receipt-result">
      <h2 style={{ fontSize: '1rem', marginBottom: '0.25rem' }}>Your result</h2>
      <ReleasedResult result={view} />
      <p style={{ marginBottom: 0 }}>
        <Link href={`/student/results/${attemptId}`}>Open the full result →</Link>
      </p>
    </div>
  );
}
