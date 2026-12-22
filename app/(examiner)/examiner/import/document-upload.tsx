'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  MAX_PDF_BYTES,
  SAMPLE_DOCUMENT_LINES,
  SAMPLE_DOCUMENT_RULES,
  type BankRow,
  type ImportDraftSummary,
} from '@/lib/contracts';

/**
 * Document and QTI-package upload (docs/BUILD-SPEC.md §8 path 2, and Pass 13).
 *
 * ONE control for three kinds of file, because they are one import: a PDF, a
 * plain-text Q&A document and a QTI 2.1 content package all become draft
 * questions on the same review screen and are committed by the same atomic RPC.
 * The server decides which reader to use from the BYTES — a browser's content
 * type for a .zip is whatever the operating system told it.
 *
 * Presentation only. It posts the file and navigates to the review screen; it
 * parses nothing, decides nothing, and cannot write a question — the parse
 * happens in the worker and the only route into the bank is the confirm button
 * on the review screen.
 */

const STATUS_LABEL: Record<string, string> = {
  queued: 'Waiting to be read',
  parsing: 'Reading…',
  ready: 'Ready for review',
  unparseable: 'Could not be read',
  failed: 'Failed',
  committed: 'Imported',
  cancelled: 'Cancelled',
};

export function DocumentUpload({
  banks,
  drafts,
}: {
  banks: BankRow[];
  drafts: ImportDraftSummary[];
}) {
  const router = useRouter();
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<string[]>([]);

  async function upload(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !bankId) return;

    setBusy(true);
    setError(null);
    setDetails([]);

    try {
      const form = new FormData();
      form.set('bankId', bankId);
      form.set('file', file);

      const response = await fetch('/api/v1/imports/drafts', { method: 'POST', body: form });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const body = payload as { error?: string; details?: Array<{ message: string }> };
        setError(body.error ?? 'The document could not be uploaded');
        setDetails((body.details ?? []).map((issue) => issue.message));
        return;
      }

      const { draftId } = payload as { draftId: string };
      router.push(`/examiner/import/drafts/${draftId}`);
    } catch {
      setError('Network error. Nothing was uploaded.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="panel" onSubmit={upload}>
        <h2>PDF-assisted import (PDF, Q&amp;A document or QTI package)</h2>
        <p className="muted" style={{ marginTop: '-0.35rem' }}>
          For when all you have is last year&rsquo;s paper. The file is read in the background
          and you check every question before anything is written.
        </p>

        {error ? (
          <p className="alert" role="alert" data-testid="upload-error">
            {error}
            {details.length > 0 ? (
              <ul style={{ marginBottom: 0 }}>
                {details.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            ) : null}
          </p>
        ) : null}

        <label className="field" htmlFor="draft-bank">
          <span>Question bank</span>
          <select
            id="draft-bank"
            className="btn outline"
            style={{ width: '100%', textAlign: 'left' }}
            value={bankId}
            onChange={(event) => setBankId(event.target.value)}
            data-testid="draft-bank"
          >
            {banks.length === 0 ? <option value="">No banks available</option> : null}
            {banks.map((bank) => (
              <option key={bank.id} value={bank.id}>
                {bank.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field" htmlFor="draft-file">
          <span>
            Document or package (.pdf, .txt, or a QTI 2.1 .zip / .xml, up to{' '}
            {MAX_PDF_BYTES / 1024 / 1024} MB)
          </span>
          <input
            id="draft-file"
            type="file"
            accept={[
              '.pdf',
              '.txt',
              '.zip',
              '.xml',
              'application/pdf',
              'application/x-pdf',
              'text/plain',
              'application/zip',
              'application/x-zip-compressed',
              'text/xml',
              'application/xml',
            ].join(',')}
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            data-testid="draft-file"
          />
          <span className="field-hint">
            A spreadsheet does not go here &mdash; use <b>Structured spreadsheet</b> above.
          </span>
        </label>

        <button
          className="btn primary"
          type="submit"
          disabled={busy || !file || !bankId}
          data-testid="draft-upload"
        >
          {busy ? 'Uploading…' : 'Upload and read'}
        </button>

        <p className="muted" style={{ marginTop: '0.75rem' }}>
          The file is read in the background and turned into <strong>draft</strong> questions.
          You are then taken to the <strong>review screen</strong>, where you check every question
          one at a time; nothing is added to the bank until you press confirm there, and this path
          never publishes on its own. Figures are not imported; attach them by hand afterwards.
        </p>

        {/*
          The layout specification, on the screen where the file is chosen.

          A tester's real PDF produced no questions, and the parser's own
          refusal — accurate, and about what was MISSING — was the first time
          anyone had been told what this importer looks for. The conventions
          live in `pdf-structure.ts`'s regular expressions; `SAMPLE_DOCUMENT_RULES`
          is those conventions written out, and the sample below is a document
          that satisfies every one of them and can be uploaded as it stands.
        */}
        <details className="spaced" data-testid="draft-help">
          <summary>
            <b>What this importer can read</b> — and a sample paper to compare yours against
          </summary>

          <div style={{ marginTop: '0.75rem' }}>
            <p>
              Questions are recognised by the conventions a printed paper already uses. A
              document that does not follow them is reported as unreadable rather than guessed
              at, and nothing is written.
            </p>

            <ul>
              {SAMPLE_DOCUMENT_RULES.map((rule) => (
                <li key={rule.rule}>
                  <strong>{rule.rule}.</strong> {rule.detail}
                </li>
              ))}
            </ul>

            <pre className="sample-document" aria-label="Sample question paper layout">
              {SAMPLE_DOCUMENT_LINES.join('\n')}
            </pre>

            <p style={{ marginBottom: 0 }}>
              <a className="btn outline btn-small" href="/api/v1/imports/sample" download>
                Download the sample paper (PDF)
              </a>{' '}
              <a
                className="btn outline btn-small"
                href="/api/v1/imports/sample?format=txt"
                download
              >
                Download it as a text document
              </a>{' '}
              <span className="muted">
                Either file imports as it stands — upload one to see the whole path work.
              </span>
            </p>
          </div>
        </details>

        <p className="muted" style={{ marginBottom: 0 }}>
          A <strong>QTI 2.1 content package</strong> (a zip holding{' '}
          <code>imsmanifest.xml</code> and one XML file per question) maps multiple choice,
          true/false, numeric entry, ordering, matching, extended text and uploads onto this
          platform&rsquo;s own question types. Anything it cannot represent — a hotspot question,
          an exact-match short answer, an item asking two questions at once — is{' '}
          <strong>flagged for you on the review screen</strong>, never dropped quietly and never
          guessed at. QTI 1.2 and QTI 3.0 packages are not read.
        </p>
      </form>

      {drafts.length > 0 ? (
        <section className="panel">
          <h2>Recent document and package imports</h2>
          <div className="table-wrap">
            <table className="table" data-testid="draft-list">
              <thead>
                <tr>
                  <th scope="col">File</th>
                  <th scope="col">Uploaded</th>
                  <th scope="col">State</th>
                  <th scope="col">Questions</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {drafts.map((draft) => (
                  <tr key={draft.id} data-testid={`draft-${draft.id}`}>
                    <th scope="row">{draft.sourceFilename}</th>
                    <td className="muted">{new Date(draft.createdAt).toLocaleString('en-GB')}</td>
                    <td
                      data-testid={`draft-status-${draft.id}`}
                      style={{
                        color:
                          draft.status === 'committed'
                            ? 'var(--ok)'
                            : draft.status === 'unparseable' || draft.status === 'failed'
                              ? 'var(--danger)'
                              : undefined,
                      }}
                    >
                      {STATUS_LABEL[draft.status] ?? draft.status}
                    </td>
                    <td>
                      {draft.status === 'committed'
                        ? (draft.committedQuestions ?? 0)
                        : draft.totalRows}
                      {draft.flaggedRows > 0 && draft.status === 'ready' ? (
                        <span className="muted"> · {draft.flaggedRows} flagged</span>
                      ) : null}
                    </td>
                    <td>
                      <a className="btn primary btn-small" href={`/examiner/import/drafts/${draft.id}`}>
                        {draft.status === 'ready' ? 'Review' : 'Open'}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>
  );
}
