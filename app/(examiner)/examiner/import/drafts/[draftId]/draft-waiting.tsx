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
 *
 * ## Why there are now TWO thresholds
 *
 * There was one, at four minutes, and that is how "I uploaded a PDF and nothing
 * happened" came to be a bug report rather than a sentence on the screen: with
 * no worker and no Redis, the draft stays `queued`, and for four minutes this
 * panel said only "Waiting to be read…". Four minutes is far longer than anyone
 * watches a page before concluding the feature is broken.
 *
 * So SLOW (20s) says what is being waited for and that it is safe to leave,
 * which is true of a long document; STALLED (90s) says plainly that the import
 * worker is probably not running and names what to do about it. The draft is
 * untouched either way — it is still queued, and the sweeper reads it whenever
 * the worker comes back.
 */

const POLL_MS = 2_000;
/** Long enough to be unusual for a short paper, short enough to say something. */
const SLOW_MS = 20_000;
/** By here, nothing is reading the queue. Say so. */
const STALLED_MS = 90_000;
const GIVE_UP_MS = 4 * 60_000;

export function DraftWaiting({ draftId, status }: { draftId: string; status: string }) {
  const router = useRouter();
  const [elapsed, setElapsed] = useState(0);
  /** Bumped by "Check again", which starts the poll over. */
  const [round, setRound] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();

    const tick = async () => {
      if (cancelled) return;
      const waited = Date.now() - startedAt;
      setElapsed(waited);
      if (waited > GIVE_UP_MS) {
        clearInterval(timer);
        return;
      }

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
  }, [draftId, router, round]);

  const stalled = elapsed > STALLED_MS;
  const slow = elapsed > SLOW_MS;

  return (
    <section className="panel" data-testid="draft-waiting">
      <h2>{status === 'parsing' ? 'Reading the document…' : 'Waiting to be read…'}</h2>

      <p className="muted">
        You can leave this page and come back. You will check every question before it is added.
      </p>

      {stalled ? (
        <p className="notice err" role="status" data-testid="draft-stalled">
          <span>
            <strong>This document has not been read yet.</strong> It is safe and still in the queue;
            ask your administrator to check that the import service is running.
          </span>
        </p>
      ) : slow ? (
        <p className="notice warn" role="status" data-testid="draft-slow">
          <span>Still reading. A long paper can take a minute.</span>
        </p>
      ) : null}

      {elapsed > GIVE_UP_MS ? (
        <div className="btn-row" role="status" data-testid="draft-gave-up">
          <span>This page has stopped checking for updates.</span>
          <button
            className="btn outline btn-small"
            type="button"
            onClick={() => {
              setElapsed(0);
              setRound((current) => current + 1);
              router.refresh();
            }}
          >
            Check again
          </button>
        </div>
      ) : null}
    </section>
  );
}
