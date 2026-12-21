'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { BankRow, ImportCommitResult, ImportDryRunResult } from '@/lib/contracts';

/**
 * Upload → row-by-row preview → confirm (docs/BUILD-SPEC.md §8).
 *
 * Presentation only. Every decision — which sheet, which columns, whether a row
 * is valid, whether the import may proceed — is made server-side by
 * lib/services/imports. This component uploads bytes and renders what comes back;
 * it contains no parsing or validation logic of its own.
 */
export function ImportWizard({ banks }: { banks: BankRow[] }) {
  const router = useRouter();

  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [sheetName, setSheetName] = useState('');
  const [preview, setPreview] = useState<ImportDryRunResult | null>(null);
  const [committed, setCommitted] = useState<ImportCommitResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);

  function reset() {
    setPreview(null);
    setCommitted(null);
    setError(null);
  }

  async function runDryRun(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !bankId) return;

    setBusy('preview');
    reset();

    const body = new FormData();
    body.set('bankId', bankId);
    body.set('file', file);
    if (sheetName.trim()) body.set('sheetName', sheetName.trim());

    try {
      const response = await fetch('/api/v1/imports/dry-run', { method: 'POST', body });
      const payload: unknown = await response.json();

      if (!response.ok) {
        setError(readError(payload, 'Preview failed'));
        return;
      }
      setPreview(payload as ImportDryRunResult);
    } catch {
      setError('Network error while uploading. Check your connection and try again.');
    } finally {
      setBusy(null);
    }
  }

  async function commit() {
    if (!file || !preview) return;

    setBusy('commit');
    setError(null);

    const body = new FormData();
    body.set('bankId', preview.bankId);
    body.set('file', file);
    body.set('fingerprint', preview.fingerprint);
    if (preview.sheetName) body.set('sheetName', preview.sheetName);

    try {
      const response = await fetch('/api/v1/imports/commit', { method: 'POST', body });
      const payload: unknown = await response.json();

      if (!response.ok) {
        setError(readError(payload, 'Import failed'));
        return;
      }
      setCommitted(payload as ImportCommitResult);
      setPreview(null);
      router.refresh();
    } catch {
      setError('Network error while importing. Nothing was written.');
    } finally {
      setBusy(null);
    }
  }

  if (banks.length === 0) {
    return (
      <section className="panel">
        <h2>No question banks</h2>
        <p className="muted">
          Create a bank before importing questions. A bank is the authorisation root: you own it,
          and your org admins can see it.
        </p>
      </section>
    );
  }

  return (
    <>
      <form className="panel" onSubmit={runDryRun}>
        <h2>1 · Upload</h2>

        <label className="field" htmlFor="bank">
          <span>Question bank</span>
          <select
            id="bank"
            className="btn outline"
            style={{ width: '100%', textAlign: 'left' }}
            value={bankId}
            onChange={(e) => {
              setBankId(e.target.value);
              reset();
            }}
          >
            {banks.map((bank) => (
              <option key={bank.id} value={bank.id}>
                {bank.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field" htmlFor="file">
          <span>XLSX file</span>
          <input
            id="file"
            type="file"
            accept=".xlsx,.xlsm,.xls"
            required
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              reset();
            }}
          />
        </label>

        <label className="field" htmlFor="sheet">
          <span>
            Sheet name <span className="muted">(optional — the first sheet is used by default)</span>
          </span>
          <input
            id="sheet"
            type="text"
            value={sheetName}
            placeholder="Questions"
            onChange={(e) => setSheetName(e.target.value)}
          />
        </label>

        <button className="btn primary" type="submit" disabled={busy !== null || !file}>
          {busy === 'preview' ? 'Checking…' : 'Preview import'}
        </button>{' '}
        <a className="btn outline" href="/api/v1/imports/template">
          Download template
        </a>
      </form>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {committed ? (
        <section className="panel">
          <h2>Imported</h2>
          <p>
            <strong>{committed.questionsCreated}</strong> questions and{' '}
            <strong>{committed.versionsCreated}</strong> versions were written to the bank from{' '}
            <code>{committed.fileName}</code>.
          </p>
          <p className="muted">
            Audit event #{committed.auditEventId ?? '—'} · fingerprint{' '}
            <code>{committed.fingerprint.slice(0, 12)}…</code>
          </p>
        </section>
      ) : null}

      {preview ? <Preview preview={preview} busy={busy} onConfirm={commit} /> : null}
    </>
  );
}

function Preview({
  preview,
  busy,
  onConfirm,
}: {
  preview: ImportDryRunResult;
  busy: 'preview' | 'commit' | null;
  onConfirm: () => void;
}) {
  return (
    <>
      <section className="panel">
        <h2>2 · Preview</h2>

        <p>
          Sheet <code>{preview.sheetName || '—'}</code> ·{' '}
          <strong>{preview.totalRows}</strong> rows ·{' '}
          <span style={{ color: 'var(--ok)' }}>{preview.validRows} valid</span>
          {preview.invalidRows > 0 ? (
            <>
              {' · '}
              <span style={{ color: 'var(--danger)' }}>{preview.invalidRows} with errors</span>
            </>
          ) : null}
        </p>

        {preview.fileIssues.length > 0 ? (
          <div className="alert" role="alert">
            <strong>The sheet could not be read:</strong>
            <ul style={{ margin: '0.5rem 0 0' }}>
              {preview.fileIssues.map((issue, index) => (
                <li key={index}>
                  {issue.column ? <code>{issue.column}</code> : null} {issue.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {Object.keys(preview.columnMap).length > 0 ? (
          <details>
            <summary className="muted">How the columns were matched (by header, not position)</summary>
            <div className="table-wrap" style={{ marginTop: '0.75rem' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Header in your sheet</th>
                    <th>Mapped to</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(preview.columnMap).map(([header, field]) => (
                    <tr key={header}>
                      <td>{header}</td>
                      <td>
                        <code>{field}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        ) : null}
      </section>

      {preview.rows.length > 0 ? (
        <section className="panel">
          <h2>Rows</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Status</th>
                  <th>Type</th>
                  <th>Stem</th>
                  <th>Answer</th>
                  <th>Marks</th>
                  <th>Errors</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => (
                  <tr key={row.rowNumber}>
                    <td>{row.rowNumber}</td>
                    <td style={{ color: row.ok ? 'var(--ok)' : 'var(--danger)', fontWeight: 600 }}>
                      {row.ok ? 'OK' : 'Error'}
                    </td>
                    <td>{row.type ? <code>{row.type}</code> : '—'}</td>
                    <td style={{ maxWidth: '22rem' }}>{row.stem || '—'}</td>
                    <td>{row.answerSummary || '—'}</td>
                    <td className="muted">{row.marks}</td>
                    <td>
                      {row.issues.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
                          {row.issues.map((issue, index) => (
                            <li key={index} style={{ color: 'var(--danger)' }}>
                              {issue.column ? (
                                <>
                                  <code>{issue.column}</code>:{' '}
                                </>
                              ) : null}
                              {issue.message}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section className="panel">
        <h2>3 · Confirm</h2>
        {preview.clean ? (
          <>
            <p>
              All {preview.totalRows} rows are valid. Importing writes {preview.totalRows} questions,
              each with version 1, to the bank.
            </p>
            <button className="btn primary" type="button" onClick={onConfirm} disabled={busy !== null}>
              {busy === 'commit' ? 'Importing…' : `Import ${preview.totalRows} questions`}
            </button>
          </>
        ) : (
          <p className="muted">
            Nothing has been written. Fix the rows flagged above and upload the file again — an
            import only proceeds when every row is valid.
          </p>
        )}
      </section>
    </>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
