'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { inZone } from '@/app/_components/result-format';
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
        <p className="muted">
          Turn an existing question paper into questions. You check each one before it is added.
        </p>

        {error ? (
          <div className="alert" role="alert" data-testid="upload-error">
            {error}
            {details.length > 0 ? (
              <ul style={{ marginBottom: 0 }}>
                {details.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <label className="field" htmlFor="draft-bank">
          <span>Question bank</span>
          <select
            id="draft-bank"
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
            For CSV or Excel files, use <b>Structured spreadsheet</b> above.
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
          <summary>Learn more: supported layouts and a sample paper</summary>

          <div style={{ marginTop: '0.75rem' }}>
            <p>
              Your document should follow this layout. If it cannot be read, nothing is added.
              Pictures are not imported, so add them afterwards.
            </p>

            <ul>
              {SAMPLE_DOCUMENT_RULES.map((rule) => (
                <li key={rule.rule}>
                  <strong>{rule.rule}.</strong> {rule.detail}
                </li>
              ))}
            </ul>

            <p>
              <strong>QTI packages:</strong> version 2.1 only. Questions this portal cannot support
              are marked for you to rewrite or leave out.
            </p>

            <pre className="sample-document" aria-label="Sample question paper layout">
              {SAMPLE_DOCUMENT_LINES.join('\n')}
            </pre>

            <p style={{ marginBottom: 0 }}>
              <a className="btn outline btn-small" href="/api/v1/imports/sample" download>
                Sample paper (PDF)
              </a>{' '}
              <a
                className="btn outline btn-small"
                href="/api/v1/imports/sample?format=txt"
                download
              >
                Sample paper (text)
              </a>{' '}
              <span className="muted">Upload either file to try it out.</span>
            </p>
          </div>
        </details>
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
                    <th scope="row" className="cell-text">
                      {draft.sourceFilename}
                    </th>
                    <td className="muted">{inZone(draft.createdAt, 'UTC')} UTC</td>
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
                        : draft.status === 'queued' || draft.status === 'parsing'
                          ? '—'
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
