'use client';

import { useCallback, useId, useState } from 'react';
import type { ArtifactView, CaptureTokenView, ResponseValue } from '@/lib/contracts';
import { CameraCapture } from './camera-capture';
import { QrCode } from './qr-code';
import { Icon, type IconName } from './icons';

/**
 * The three manually-marked answer controls (Pass 8 — §15.2).
 *
 * Lifted out of `question-view.tsx` because they are the only controls in this
 * system that TALK TO THE SERVER while the candidate is answering: an essay is
 * text and saves through the ordinary outbox, but a file answer is an upload,
 * and an upload is a request with its own failure modes, progress and retries.
 * Keeping them beside the radio buttons would have made that file the place
 * where "a question is rendered" and "a file is uploaded" lived together.
 *
 * They still decide nothing. Whether a file is acceptable is decided by the
 * server from its bytes; whether the attempt may accept it is decided by
 * `attach_answer_artifact()`; what the answer IS, is read back from the server.
 */

/* ---------------------------------------------------------------------------
 * essay
 * ------------------------------------------------------------------------- */

/**
 * A written answer, with a live word count.
 *
 * The limit is ADVISORY and the box never stops accepting text. A hard cutoff
 * mid-sentence at the moment of submission is precisely the "lost answer" trap
 * §10 exists to prevent, and an over-long answer is a marking decision a rubric
 * can express. What the runner does is tell the candidate where they stand, in
 * the same words the marker will see — the count comes from the engine's
 * `countWords`, so the candidate's number and the marker's are one
 * implementation.
 */
export function EssayAnswer({
  value,
  wordLimit,
  minWords,
  rows,
  disabled,
  onAnswer,
  countWords,
}: {
  value: ResponseValue;
  wordLimit?: number | undefined;
  minWords?: number | undefined;
  rows?: number | undefined;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  /** The engine's counter, injected so this file imports nothing impure. */
  countWords: (text: string) => number;
}) {
  const text = value && 'text' in value && typeof value.text === 'string' ? value.text : '';
  const words = countWords(text);
  const inputId = useId();

  const overLimit = wordLimit !== undefined && words > wordLimit;
  const underMinimum = minWords !== undefined && words > 0 && words < minWords;

  return (
    <div className="essay-answer">
      <label className="field" htmlFor={inputId}>
        <span>Your answer</span>
        <textarea
          id={inputId}
          rows={rows ?? 12}
          value={text}
          disabled={disabled}
          spellCheck
          data-testid="essay-answer"
          onChange={(event) => onAnswer({ text: event.target.value })}
        />
      </label>

      <p
        className="muted essay-count"
        data-testid="essay-word-count"
        data-words={words}
        data-over={overLimit ? 'true' : 'false'}
      >
        <strong>{words}</strong> {words === 1 ? 'word' : 'words'}
        {wordLimit !== undefined ? <> · suggested limit {wordLimit}</> : null}
        {minWords !== undefined ? <> · at least {minWords}</> : null}
      </p>

      {overLimit ? (
        <p className="alert" role="status" data-testid="essay-over-limit">
          You are past the suggested limit. Your whole answer is saved, but the marker may consider
          its length.
        </p>
      ) : null}
      {underMinimum ? (
        <p className="muted" role="status">
          This question asks for at least {minWords} words.
        </p>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * fill in the blank (Pass 15)
 * ------------------------------------------------------------------------- */

/**
 * The sentence, with an input where each gap is.
 *
 * ## It renders the STEM
 *
 * Every other control in this file renders BELOW the stem. This one renders the
 * stem itself, because a fill-in-the-blank question is a sentence with holes in
 * it and separating the two — a paragraph, then a list of boxes — is a
 * different, worse question. `question-view.tsx` therefore hands it the stem
 * and the copy guards, and does not render its own stem paragraph for this
 * type.
 *
 * ## Accessibility
 *
 * Each input carries an accessible name: the author's label when there is one
 * ("the city"), otherwise "Blank 2 of 3". A screen-reader user tabbing through
 * the sentence is told which gap they are in either way, which is the minimum
 * for a question whose whole structure is positional.
 *
 * `autoComplete="off"`, `autoCorrect="off"`, `autoCapitalize="off"` and
 * `spellCheck={false}`: a browser that corrects "recieve" to "receive", or
 * capitalises the first word of a gap, would be answering the question. The
 * engine's normalisation decides what counts as the same answer; the browser
 * must not get a vote.
 *
 * ## What it sends
 *
 * Always EVERY blank, including the empty ones. A gap the candidate typed into
 * and then cleared is a saved act, not an absence (the Pass 7 rule), so the
 * cleared string is sent and the engine normalises it away. The engine reads an
 * all-empty set as unanswered, which is what makes "unanswered scores 0, never
 * a penalty" hold for the gesture a candidate actually makes.
 */
export function FillInBlankAnswer({
  stem,
  blanks,
  value,
  disabled,
  onAnswer,
  splitStem,
  copyGuards,
}: {
  stem: string;
  blanks: ReadonlyArray<{
    id: string;
    label?: string | undefined;
    normalization: { trim: boolean; caseSensitive: boolean; collapseSpaces: boolean };
  }>;
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  /** The engine's `splitStemByBlanks`, injected so this file stays impure-free. */
  splitStem: (stem: string) => Array<{ kind: 'text'; text: string } | { kind: 'blank'; index: number }>;
  /** The Pass 5 copy guards, applied to the prose exactly as to any other stem. */
  copyGuards: React.HTMLAttributes<HTMLElement>;
}) {
  const typed =
    value && typeof value === 'object' && 'blanks' in value && value.blanks !== null
      ? (value.blanks as Record<string, string>)
      : {};

  const segments = splitStem(stem);

  function change(id: string, next: string) {
    // Every blank, every time — see the note above about a cleared gap.
    const all: Record<string, string> = {};
    for (const blank of blanks) all[blank.id] = typed[blank.id] ?? '';
    all[id] = next;
    onAnswer({ blanks: all });
  }

  /**
   * Whether any gap in this sentence ignores capitalisation or spacing.
   *
   * Said once, under the sentence, rather than on every input: it is the same
   * sentence for all of them in the overwhelming majority of items, and a hint
   * repeated beside four boxes is noise a candidate learns to skip.
   */
  const anyLoose = blanks.some(
    (blank) => !blank.normalization.caseSensitive || blank.normalization.collapseSpaces,
  );
  const anyStrict = blanks.some((blank) => blank.normalization.caseSensitive);

  return (
    <div className="fill-in-blank" data-testid="fill-in-blank">
      <p className="question-stem no-copy fib-stem" data-testid="question-stem" {...copyGuards}>
        {segments.map((segment, index) => {
          if (segment.kind === 'text') {
            return <span key={`t${index}`}>{segment.text}</span>;
          }

          const blank = blanks[segment.index - 1];
          if (blank === undefined) return null;

          const name =
            blank.label !== undefined && blank.label !== ''
              ? blank.label
              : `Blank ${segment.index} of ${blanks.length}`;

          return (
            <input
              key={blank.id}
              type="text"
              className="blank-input"
              aria-label={name}
              title={name}
              value={typed[blank.id] ?? ''}
              disabled={disabled}
              maxLength={200}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-testid={`blank-${segment.index}`}
              data-blank-id={blank.id}
              onChange={(event) => change(blank.id, event.target.value)}
              /*
                The stem suppresses paste to stop a question walking out of the
                building; the INPUT must not, or a candidate cannot paste their
                own working into their own answer. The guard is on the prose.
              */
              onPaste={(event) => event.stopPropagation()}
              onCopy={(event) => event.stopPropagation()}
              onCut={(event) => event.stopPropagation()}
              onContextMenu={(event) => event.stopPropagation()}
            />
          );
        })}
      </p>

      <p className="muted" data-testid="blank-hint">
        {blanks.length === 1 ? 'Type your answer in the gap.' : `Type an answer in each of the ${blanks.length} gaps.`}
        {anyLoose ? ' Extra spaces are ignored.' : ''}
        {anyStrict ? ' Capitalisation matters here.' : anyLoose ? ' Capitalisation does not matter.' : ''}
      </p>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * The shared artifact list
 * ------------------------------------------------------------------------- */

const SCAN_LABEL: Record<ArtifactView['scanStatus'], string> = {
  pending: 'Checking…',
  clean: 'Saved',
  infected: 'Rejected by the file check',
  error: 'Could not be checked',
  skipped: 'Saved',
};

/**
 * The files attached to this question.
 *
 * `pending` says "Checking…" and NOT "not saved", because the answer is saved —
 * the scan decides whether a marker may be handed the bytes, not whether the
 * answer counts. Telling a candidate otherwise at 10:55 would be false and
 * frightening.
 */
function ArtifactList({
  artifacts,
  attemptId,
  attemptItemId,
  disabled,
  onRemove,
}: {
  artifacts: ArtifactView[];
  attemptId: string;
  attemptItemId: string;
  disabled: boolean;
  onRemove: (artifactId: string) => void;
}) {
  if (artifacts.length === 0) {
    return (
      <p className="muted" data-testid="artifact-empty">
        Nothing attached yet.
      </p>
    );
  }

  return (
    <ul className="artifact-list" data-testid="artifact-list" data-count={artifacts.length}>
      {artifacts.map((artifact) => (
        <li key={artifact.id} className="artifact" data-testid={`artifact-${artifact.id}`}>
          {artifact.kind === 'image' && artifact.scanStatus !== 'infected' ? (
            /* eslint-disable-next-line @next/next/no-img-element -- a signed,
               short-lived cross-origin URL behind a redirect; see question-view.tsx. */
            <img
              className="artifact-thumb"
              src={`/api/v1/attempts/${attemptId}/items/${attemptItemId}/artifacts/${artifact.id}`}
              alt={`Your uploaded answer: ${artifact.fileName}`}
              loading="lazy"
            />
          ) : (
            <span className="artifact-icon" aria-hidden="true">
              <Icon name="file" />
            </span>
          )}

          <span className="artifact-meta">
            <strong>{artifact.fileName}</strong>
            <span className="muted">
              {(artifact.bytes / 1024).toFixed(0)} KB · {artifact.captureMethod} ·{' '}
              <span data-testid={`scan-${artifact.id}`}>{SCAN_LABEL[artifact.scanStatus]}</span>
            </span>
            {artifact.scanStatus === 'infected' ? (
              <span className="alert" role="alert">
                This file was rejected by the automatic file check. Tell your invigilator, and
                attach a different file.
              </span>
            ) : null}
          </span>

          <button
            className="btn outline btn-small"
            type="button"
            disabled={disabled}
            data-testid={`remove-${artifact.id}`}
            onClick={() => onRemove(artifact.id)}
          >
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

/* ---------------------------------------------------------------------------
 * The phone hand-off (§15.2 method 3)
 * ------------------------------------------------------------------------- */

/**
 * A QR code encoding a short-lived, single-use link to a mobile capture page
 * bound to THIS question.
 *
 * The code is minted on demand, not on render: a token issued when the page
 * loaded would have expired by the time the candidate reached question 7, and
 * minting one per question per page view would fill the table with capabilities
 * nobody used. Issuing also revokes the item's previous token, so the drawer
 * never accumulates.
 *
 * The URL is shown as text beside the code, because a phone that will not scan
 * is a real thing at 09:00 in a lab.
 */
function PhoneHandoff({
  attemptId,
  attemptItemId,
  disabled,
  onRefresh,
}: {
  attemptId: string;
  attemptItemId: string;
  disabled: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [token, setToken] = useState<CaptureTokenView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function mint() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/v1/attempts/${attemptId}/items/${attemptItemId}/capture-token`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        },
      );
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError((payload as { error?: string }).error ?? 'The capture link could not be created');
        return;
      }
      setToken(payload as CaptureTokenView);
    } catch {
      setError('Network error. Nothing was created.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="capture-panel">
      {error ? (
        <p className="alert" role="alert" data-testid="qr-error">
          {error}
        </p>
      ) : null}

      {token === null ? (
        <>
          <p className="muted">
            Scan the QR code with your phone to take the photo. It works once and expires in a few
            minutes.
          </p>
          <button
            className="btn outline"
            type="button"
            disabled={disabled || busy}
            data-testid="qr-request"
            onClick={() => void mint()}
          >
            {busy ? 'Creating…' : 'Show the QR code'}
          </button>
        </>
      ) : (
        <>
          <QrCode
            value={token.url}
            label="Scan this with your phone to take a photo of your answer"
          />
          <p className="muted">
            Scan with your phone&rsquo;s camera, or type this link:{' '}
            <code data-testid="qr-url">{token.url}</code>
          </p>
          <p className="muted">
            This link expires at {new Date(token.expiresAt).toLocaleTimeString()} and works once.
          </p>
          <div className="capture-actions">
            <button
              className="btn primary"
              type="button"
              data-testid="qr-done"
              onClick={() => void onRefresh()}
            >
              I have taken the photo
            </button>
            <button
              className="btn outline"
              type="button"
              disabled={busy}
              data-testid="qr-new"
              onClick={() => void mint()}
            >
              Show a new code
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * file_upload and photo_upload
 * ------------------------------------------------------------------------- */

type CaptureTab = 'file' | 'camera' | 'phone';

/**
 * A file or photograph answer.
 *
 * `photo_upload` offers all three of §15.2's capture methods and the candidate
 * picks; `file_upload` offers the file picker alone, because "photograph your
 * spreadsheet" is not a thing anyone wants.
 *
 * The attached list is always re-read FROM THE SERVER after any change, never
 * patched locally. The server owns the answer — `attach_answer_artifact()`
 * rewrites the response from the `answer_artifacts` table — so a local list that
 * disagreed with it would be a second, wrong idea of what the candidate has
 * answered.
 */
export function ArtifactAnswer({
  attemptId,
  attemptItemId,
  kind,
  accept,
  maxFiles,
  disabled,
  artifacts,
  onChanged,
}: {
  attemptId: string;
  attemptItemId: string;
  kind: 'file_upload' | 'photo_upload';
  accept?: string[] | undefined;
  maxFiles: number;
  disabled: boolean;
  artifacts: ArtifactView[];
  /** Re-reads the list from the server. */
  onChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<CaptureTab>('file');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inputId = useId();
  const full = artifacts.length >= maxFiles;

  const upload = useCallback(
    async (file: File, captureMethod: 'file' | 'camera') => {
      setBusy(true);
      setError(null);
      try {
        const form = new FormData();
        form.set('file', file);
        form.set('captureMethod', captureMethod);

        const response = await fetch(
          `/api/v1/attempts/${attemptId}/items/${attemptItemId}/artifacts`,
          { method: 'POST', body: form },
        );
        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          setError((payload as { error?: string }).error ?? 'That file could not be uploaded');
          return;
        }
        await onChanged();
      } catch {
        setError('Network error. Nothing was uploaded — try again.');
      } finally {
        setBusy(false);
      }
    },
    [attemptId, attemptItemId, onChanged],
  );

  async function remove(artifactId: string) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/v1/attempts/${attemptId}/items/${attemptItemId}/artifacts/${artifactId}`,
        { method: 'DELETE' },
      );
      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => ({}));
        setError((payload as { error?: string }).error ?? 'That file could not be removed');
        return;
      }
      await onChanged();
    } catch {
      setError('Network error. Nothing was removed.');
    } finally {
      setBusy(false);
    }
  }

  /*
    The reference's three `.mode` cards: Computer upload, Webcam capture, Phone
    QR upload. A `file_upload` question offers only the first — the other two
    produce a photograph, which is a different answer to a different question.
  */
  const tabs: Array<{ id: CaptureTab; label: string; icon: IconName }> =
    kind === 'photo_upload'
      ? [
          { id: 'file', label: 'Computer upload', icon: 'upload' },
          { id: 'camera', label: 'Webcam capture', icon: 'camera' },
          { id: 'phone', label: 'Phone QR upload', icon: 'qr' },
        ]
      : [{ id: 'file', label: 'Computer upload', icon: 'upload' }];

  return (
    <div className="artifact-answer" data-testid="artifact-answer" data-kind={kind}>
      <ArtifactList
        artifacts={artifacts}
        attemptId={attemptId}
        attemptItemId={attemptItemId}
        disabled={disabled || busy}
        onRemove={(id) => void remove(id)}
      />

      {error ? (
        <p className="alert" role="alert" data-testid="artifact-error">
          {error}
        </p>
      ) : null}

      {full ? (
        <p className="muted" data-testid="artifact-full">
          You have attached the maximum of {maxFiles}. Remove one to attach another.
        </p>
      ) : (
        <>
          {tabs.length > 1 ? (
            <div
              className="grid g3 spaced capture-tabs"
              role="tablist"
              aria-label="How to add your answer"
            >
              {tabs.map((entry) => (
                <button
                  key={entry.id}
                  className={`mode${tab === entry.id ? ' active' : ''}`}
                  type="button"
                  role="tab"
                  aria-selected={tab === entry.id}
                  data-testid={`capture-tab-${entry.id}`}
                  onClick={() => setTab(entry.id)}
                >
                  <Icon name={entry.icon} size={28} />
                  <b>{entry.label}</b>
                </button>
              ))}
            </div>
          ) : null}

          {tab === 'file' ? (
            <div className="capture-panel">
              <label className="field" htmlFor={inputId}>
                <span>{kind === 'photo_upload' ? 'Choose a photo' : 'Choose a file'}</span>
                <input
                  id={inputId}
                  type="file"
                  accept={
                    kind === 'photo_upload'
                      ? 'image/png,image/jpeg,image/webp,image/gif'
                      : (accept ?? []).join(',') || undefined
                  }
                  disabled={disabled || busy}
                  data-testid="artifact-file"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void upload(file, 'file');
                  }}
                />
              </label>
              {accept && accept.length > 0 ? (
                <p className="muted">This question accepts {accept.join(', ')}.</p>
              ) : null}
              {busy ? <p className="muted">Uploading…</p> : null}
            </div>
          ) : null}

          {tab === 'camera' ? (
            <CameraCapture
              disabled={disabled || busy}
              onCapture={(file) => upload(file, 'camera')}
            />
          ) : null}

          {tab === 'phone' ? (
            <PhoneHandoff
              attemptId={attemptId}
              attemptItemId={attemptItemId}
              disabled={disabled || busy}
              onRefresh={onChanged}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
