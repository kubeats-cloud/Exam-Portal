'use client';

import { useState } from 'react';
import type { CaptureSessionView } from '@/lib/contracts';
import { ExamBrandBar } from '@/app/_components/brand';

/**
 * The phone's side of the QR hand-off (§15.2 method 3).
 *
 * ## One control, and it is the native one
 *
 * `<input type="file" accept="image/*" capture="environment">` opens the
 * phone's own camera app. Not `getUserMedia` — the native capture UI has the
 * focus, exposure, flash and orientation handling that a handwritten page cannot
 * match, the candidate already knows how to use it, and it works on an old
 * Android where a `<video>` element may not. A candidate photographing four
 * sides of working on a bad lab network needs the control that takes the best
 * picture in the fewest taps.
 *
 * ## It tells them what happened, and it only happens once
 *
 * The token is single-use, so there is exactly one successful upload per scan
 * and the page says so plainly afterwards. The failure cases — expired,
 * already used, wrong type, too big — are each reported in the words that lead
 * to the right next action, because the person reading this is in an exam.
 */
export function CapturePage({
  token,
  session,
}: {
  token: string;
  session: CaptureSessionView;
}) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [count, setCount] = useState(session.attached);

  async function upload(file: File) {
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set('file', file);

      const response = await fetch(`/api/v1/capture/${token}/upload`, {
        method: 'POST',
        body: form,
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError((payload as { error?: string }).error ?? 'That photo could not be uploaded');
        return;
      }

      setCount((payload as { count?: number }).count ?? count + 1);
      setDone(true);
    } catch {
      setError('Your phone could not reach the exam server. Check its connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <main className="shell capture-shell" data-testid="capture-done">
      <ExamBrandBar />
        <h1>Photo added</h1>
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          Your photo is attached to question {session.questionPosition}.
          {count > 0 ? ` There ${count === 1 ? 'is' : 'are'} now ${count} attached.` : ''}
        </p>
        <p>
          Go back to the exam on your computer. The photo will be there — press{' '}
          <strong>I have taken the photo</strong> if it has not appeared yet.
        </p>
        <p className="muted">
          This link has been used. For another photo, show a new QR code on the exam screen.
        </p>
      </main>
    );
  }

  return (
    <main className="shell capture-shell" data-testid="capture-page">
      <ExamBrandBar />
      <h1>Question {session.questionPosition}</h1>
      <p className="muted">
        Take a photo of your answer. It goes straight to your exam — you do not need to sign in on
        this phone.
      </p>

      {count > 0 ? (
        <p className="muted" data-testid="capture-attached">
          {count} already attached to this question.
        </p>
      ) : null}

      {error ? (
        <p className="alert" role="alert" data-testid="capture-error">
          {error}
        </p>
      ) : null}

      <label className="field capture-field" htmlFor="capture-file">
        <span>Photo of your answer</span>
        <input
          id="capture-file"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          // Opens the phone's own camera app rather than its photo library.
          capture="environment"
          disabled={busy}
          data-testid="capture-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void upload(file);
          }}
        />
      </label>

      {busy ? (
        <p className="muted" role="status" data-testid="capture-busy">
          Uploading… keep this page open.
        </p>
      ) : null}

      <p className="muted">
        This link works once and expires at{' '}
        {/* The phone's own time zone, which the server rendering this cannot know. */}
        <time dateTime={session.expiresAt} suppressHydrationWarning>
          {new Date(session.expiresAt).toLocaleTimeString()}
        </time>
        .
      </p>
    </main>
  );
}
