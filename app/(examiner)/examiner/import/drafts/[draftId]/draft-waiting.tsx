'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * "We are reading your document."
 *
 * The parse happens in the worker, so the page has to find out when it is done.
 * A short poll, for the same reason the invigilator board uses one (Pass 5): a
 * socket server is machinery this app does not have, and a document that takes
 * ten seconds to read does not need sub-second news.
 *
 * It gives up after a few minutes rather than polling forever. A parse that has
 * not finished by then is a worker that is not running, and an examiner is
 * better told that than left watching a spinner.
 */

const POLL_MS = 2_000;
const GIVE_UP_MS = 4 * 60_000;

export function DraftWaiting({ draftId, status }: { draftId: string; status: string }) {
  const router = useRouter();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();

    const tick = async () => {
      if (cancelled) return;
      const waited = Date.now() - startedAt;
      setElapsed(waited);
      if (waited > GIVE_UP_MS) return;

      try {
        const response = await fetch(`/api/v1/imports/drafts/${draftId}`, { cache: 'no-store' });
        if (!response.ok) return;
        const draft = (await response.json()) as { status: string };
        // Anything other than still-reading is news worth re-rendering for.
        if (!cancelled && draft.status !== 'queued' && draft.status !== 'parsing') {
          router.refresh();
        }
      } catch {
        // A missed poll is nothing: the next one is two seconds away.
      }
    };

    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [draftId, router]);

  const stalled = elapsed > GIVE_UP_MS;

  return (
    <section className="panel" data-testid="draft-waiting">
      <h2>{status === 'parsing' ? 'Reading the document…' : 'Waiting to be read…'}</h2>

      {stalled ? (
        <p className="alert" role="status">
          This document has not been read yet. The import worker may not be running — ask whoever
          looks after the deployment. <strong>Nothing has been written</strong>, and the document
          is still queued: it will be read as soon as the worker is back.
        </p>
      ) : (
        <p className="muted">
          Questions are extracted in the background, so you can leave this page and come back. You
          will be asked to check every question before anything is added to the bank.
        </p>
      )}
    </section>
  );
}
