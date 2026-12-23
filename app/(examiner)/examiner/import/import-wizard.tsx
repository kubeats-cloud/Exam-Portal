'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { plural } from '@/app/_components/result-format';
import {
  QUESTION_TYPE_LABELS,
  type BankRow,
  type ImportCommitResult,
  type ImportDryRunResult,
} from '@/lib/contracts';

/**
 * Upload → row-by-row preview → confirm (docs/BUILD-SPEC.md §8).
 *
 * Presentation only. Every decision — which FORMAT, which sheet, which columns,
 * whether a row is valid, whether the import may proceed — is made server-side
 * by lib/services/imports. This component uploads bytes and renders what comes
 * back; it contains no parsing or validation logic of its own, and in particular
 * it does not decide whether a file is a CSV or a workbook: `accept` is a
 * courtesy to the file picker, and `readTabular()` decides from the bytes.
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

  /* Presentation only — it decides what to SHOW, never what to parse. */
  const isCsv = /\.csv$/iu.test(file?.name ?? '');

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
    /* Never sent for a CSV: the server REFUSES a sheet name on a one-sheet file
       rather than ignoring it, and a stale value left in the box from an earlier
       workbook would otherwise refuse the upload. */
    if (!isCsv && sheetName.trim()) body.set('sheetName', sheetName.trim());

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
    /*
      The commit sends the same INPUT the dry run was given — the sheet name the
      user typed — never the preview's REPORTED `sheetName`.

      Echoing the report was the first draft and it broke the CSV path the
      moment it existed: a CSV has no sheet, so the preview reports
      "CSV (comma-separated)" as a DESCRIPTION, and sending that back asks the
      server to select a sheet by that name, which it rightly refuses. The dry
      run said "3 rows, 3 valid" and the commit said "the sheet could not be
      read" — a preview and a commit disagreeing about the same bytes, which is
      the one thing this pipeline exists to make impossible.

      Driving both calls from the same input is also what the fingerprint
      already assumes: it pins the BYTES, so "the first sheet" resolves
      identically in both calls and there is nothing for the report to add.
    */
    if (!isCsv && sheetName.trim()) body.set('sheetName', sheetName.trim());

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
        <p className="muted">Create a question bank first, then come back to import questions.</p>
      </section>
    );
  }

  return (
    <>
      <form className="panel" onSubmit={runDryRun}>
        <h2>Structured spreadsheet (CSV / Excel)</h2>
        <p className="muted">
          Fill in the template and upload it. You see a preview before anything is added.
        </p>

        <label className="field" htmlFor="bank">
          <span>Question bank</span>
          <select
            id="bank"
            data-testid="import-bank"
            style={{ width: '100%', textAlign: 'left' }}
            value={bankId}
            disabled={busy !== null}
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
          <span>Spreadsheet file (.csv or .xlsx)</span>
          <input
            id="file"
            type="file"
            /*
              Extensions AND media types.

              `accept=".csv,.xlsx"` is what this input carried until a tester
              reported that Excel "could not be chosen": an extension-only list
              collapses to a single unnamed "Custom Files" filter in the Windows
              and macOS open dialogs, and a workbook whose extension is hidden
              or spelled differently by the exporting application then does not
              appear in it at all. Naming the media types as well is what makes
              the dialog describe the two formats it is offering. It changes
              nothing about what is ACCEPTED — `readTabular()` decides that from
              the bytes — only what the dialog shows.
            */
            accept={[
              '.csv',
              '.xlsx',
              'text/csv',
              'application/csv',
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            ].join(',')}
            required
            disabled={busy !== null}
            data-testid="import-file"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              reset();
            }}
          />
          <span className="field-hint">
            Older <code>.xls</code> and macro <code>.xlsm</code> files must be saved as{' '}
            <code>.xlsx</code> or CSV first.
          </span>
        </label>

        <label className="field" htmlFor="sheet">
          <span>
            Sheet name{' '}
            <span className="muted">(XLSX only — the first sheet is used by default)</span>
          </span>
          <input
            id="sheet"
            type="text"
            value={sheetName}
            placeholder="Questions"
            disabled={isCsv || busy !== null}
            onChange={(e) => {
              setSheetName(e.target.value);
              // The preview is of the sheet that WAS named.
              reset();
            }}
          />
          {isCsv ? (
            <span className="field-hint">
              A CSV has one sheet, so there is nothing to choose.
            </span>
          ) : null}
        </label>

        <div className="btn-row">
          <button
            className="btn primary"
            type="submit"
            data-testid="import-preview"
            disabled={busy !== null || !file}
          >
            {busy === 'preview' ? 'Checking…' : 'Preview import'}
          </button>
          <a className="btn outline" href="/api/v1/imports/template">
            Excel template
          </a>
          <a className="btn outline" href="/api/v1/imports/template?format=csv">
            CSV template
          </a>
        </div>
      </form>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {committed ? (
        <section className="panel" data-testid="import-committed">
          <h2>Imported</h2>
          <p>
            <strong>{committed.questionsCreated}</strong>{' '}
            {committed.questionsCreated === 1 ? 'question was' : 'questions were'} added from{' '}
            <code>{committed.fileName}</code>.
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
        <h2>Preview</h2>

        <p>
          Sheet <code>{preview.sheetName || '—'}</code> ·{' '}
          <strong>{preview.totalRows}</strong> {preview.totalRows === 1 ? 'row' : 'rows'} ·{' '}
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
            <summary className="muted">How your columns were matched</summary>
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
                  <th>Question</th>
                  <th>Answer</th>
                  <th>Marks</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => (
                  <tr key={row.rowNumber}>
                    <td>{row.rowNumber}</td>
                    <td style={{ color: row.ok ? 'var(--ok)' : 'var(--danger)', fontWeight: 600 }}>
                      {row.ok ? 'OK' : 'Error'}
                    </td>
                    <td>{typeName(row.type)}</td>
                    <td className="cell-text">{row.stem || '—'}</td>
                    <td className="cell-text">{row.answerSummary || '—'}</td>
                    <td className="muted">{row.marks}</td>
                    <td className={row.issues.length > 0 ? 'cell-text' : undefined}>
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
        <h2>Confirm</h2>
        {preview.clean ? (
          <>
            <p>
              {preview.totalRows === 1
                ? 'The question is ready to import.'
                : `All ${preview.totalRows} questions are ready to import.`}
            </p>
            <button
              className="btn primary"
              type="button"
              data-testid="import-commit"
              onClick={onConfirm}
              disabled={busy !== null}
            >
              {busy === 'commit' ? 'Importing…' : `Import ${plural(preview.totalRows, 'question')}`}
            </button>
          </>
        ) : (
          <p className="muted">
            Nothing has been added. Fix the rows marked above and upload the file again.
          </p>
        )}
      </section>
    </>
  );
}

/** "Multiple choice" for `mcq_single`: the first half of the shared label. */
function typeName(type: string | null | undefined): string {
  if (!type) return '—';
  return (QUESTION_TYPE_LABELS as Record<string, string>)[type]?.split(' — ')[0] ?? type;
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
