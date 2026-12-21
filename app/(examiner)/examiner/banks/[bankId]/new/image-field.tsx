'use client';

import { useState } from 'react';
import { MAX_MEDIA_BYTES, MEDIA_MIME_TYPES, type MediaAssetView, type MediaRef } from '@/lib/contracts';

/**
 * Attaches an image to a question, or to one of its options (Pass 7).
 *
 * ## Alt text is a gate, not a field
 *
 * The upload button does not become usable until a description has been typed.
 * That is the point of the component: every other layer of the system (the
 * schema, the engine, a CHECK constraint) refuses an undescribed image, and this
 * is the layer that refuses it *before* the author has wasted an upload. The
 * requirement is stated in plain language rather than as a validation error
 * after the fact — nobody should learn what alternative text is from a red box.
 *
 * ## It decides nothing
 *
 * It posts a file and reports back `{ assetId, alt }`. Whether the image is
 * acceptable is decided server-side from the BYTES (the contracts' `sniffImageMime`
 * — `file.type` is whatever the browser chose to send), and the `accept`
 * attribute below is a file-picker convenience, not a check.
 */
export function ImageField({
  bankId,
  label,
  value,
  onChange,
}: {
  bankId: string;
  label: string;
  value: MediaRef | null;
  onChange: (ref: MediaRef | null) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [altText, setAltText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const inputId = `image-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  const ready = file !== null && altText.trim().length > 0;

  async function upload() {
    if (!ready || file === null) return;

    setBusy(true);
    setError(null);
    setNote(null);

    try {
      const form = new FormData();
      form.set('bankId', bankId);
      form.set('altText', altText.trim());
      form.set('file', file);

      const response = await fetch('/api/v1/media', { method: 'POST', body: form });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError((payload as { error?: string }).error ?? 'The image could not be uploaded');
        return;
      }

      const { asset } = payload as { asset: MediaAssetView };

      /**
       * A deduplicated upload returns the description the image ALREADY has.
       *
       * Assets are content-addressed per organisation, so the same picture is
       * one row with one description — the author is told so rather than being
       * left to wonder why their wording did not stick.
       */
      if (asset.deduplicated && asset.altText !== altText.trim()) {
        setNote(
          `This image is already in your organisation, described as “${asset.altText}”. ` +
            'That description was kept. Edit it in the image library if it needs changing.',
        );
      }

      onChange({ assetId: asset.id, alt: asset.altText });
      setFile(null);
      setAltText('');
    } catch {
      setError('Network error. Nothing was uploaded.');
    } finally {
      setBusy(false);
    }
  }

  if (value) {
    return (
      <div className="panel" style={{ marginTop: '0.75rem' }}>
        <h3 style={{ marginTop: 0, fontSize: '1rem' }}>{label}</h3>
        <figure className="question-figure" style={{ marginBottom: '0.75rem' }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- a signed,
              short-lived cross-origin URL behind a redirect. */}
          <img src={`/api/v1/media/${value.assetId}/file`} alt={value.alt} />
          <figcaption className="muted">{value.alt}</figcaption>
        </figure>
        <button
          className="btn outline btn-small"
          type="button"
          data-testid={`${inputId}-remove`}
          onClick={() => onChange(null)}
        >
          Remove this image
        </button>
      </div>
    );
  }

  return (
    <div className="panel" style={{ marginTop: '0.75rem' }}>
      <h3 style={{ marginTop: 0, fontSize: '1rem' }}>{label}</h3>

      {error ? (
        <p className="alert" role="alert" data-testid={`${inputId}-error`}>
          {error}
        </p>
      ) : null}
      {note ? (
        <p className="muted" role="status">
          {note}
        </p>
      ) : null}

      <label className="field" htmlFor={inputId}>
        <span>Image file</span>
        <input
          id={inputId}
          type="file"
          accept={MEDIA_MIME_TYPES.join(',')}
          data-testid={inputId}
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setError(null);
          }}
        />
      </label>
      <p className="muted">
        PNG, JPEG, WebP or GIF, up to {MAX_MEDIA_BYTES / 1024 / 1024} MB. SVG is not accepted.
      </p>

      <label className="field" htmlFor={`${inputId}-alt`}>
        <span>
          Describe the image <strong>(required)</strong>
        </span>
        <input
          id={`${inputId}-alt`}
          type="text"
          value={altText}
          maxLength={500}
          placeholder="e.g. A circuit with two resistors in parallel across a 9 V cell"
          data-testid={`${inputId}-alt`}
          onChange={(event) => setAltText(event.target.value)}
        />
      </label>
      <p className="muted">
        This is read aloud to a candidate using a screen reader, and shown to anyone whose image
        fails to load. Describe what the picture shows, not that it is a picture.
      </p>

      <button
        className="btn primary"
        type="button"
        disabled={!ready || busy}
        data-testid={`${inputId}-upload`}
        onClick={() => void upload()}
      >
        {busy ? 'Uploading…' : 'Attach image'}
      </button>
      {file !== null && altText.trim().length === 0 ? (
        <p className="muted">A description is needed before this image can be attached.</p>
      ) : null}
    </div>
  );
}
