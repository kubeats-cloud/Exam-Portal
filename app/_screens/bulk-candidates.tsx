'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type {
  CandidateCommitResult,
  CandidateDryRunResult,
  CandidateRowPreview,
} from '@/lib/contracts';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';
import { CredentialPanel } from './candidate-credentials-panel';

/**
 * Bulk candidate enrolment (parity backlog §E #1).
 *
 * ## It is the question import's shape, deliberately
 *
 * Upload → row-by-row preview → confirm, with a `fingerprint` tying the
 * confirm to the bytes that were previewed. Not because the two features are
 * related, but because an administrator about to create two hundred accounts
 * and send two hundred emails deserves to be told exactly what will happen —
 * and because this portal already has one honest answer to that problem and
 * should not grow a second.
 *
 * The server shares the machinery as well as the shape: `readTabular()` decides
 * CSV from XLSX by the BYTES, `guardWorkbook()` applies the archive limits, and
 * `.xlsm` and `.xls` are refused with a sentence naming what to do — every one
 * of those built for the question import and hardened in the §E backlog.
 *
 * ## Presentation only
 *
 * It uploads bytes and renders what comes back. It parses nothing, decides
 * nothing, and cannot create an account: which rows are valid, which addresses
 * already exist, whether the caller may provision at all and which organisation
 * the candidates land in are all decided server-side.
 */

const STATUS_LABEL: Record<CandidateRowPreview['status'], string> = {
  create: 'Will be created',
  skip: 'Already exists — skipped',
  duplicate: 'Repeated in this file',
  error: 'Cannot be used',
};

const STATUS_COLOUR: Record<CandidateRowPreview['status'], string | undefined> = {
  create: 'var(--ok)',
  skip: 'var(--muted)',
  duplicate: 'var(--warn)',
  error: 'var(--danger)',
};

export function BulkCandidatesButton({ orgName }: { orgName: string }) {
  const router = useRouter();

  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [sendEmail, setSendEmail] = useState(true);
  const [preview, setPreview] = useState<CandidateDryRunResult | null>(null);
  const [result, setResult] = useState<CandidateCommitResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);

  function reset() {
    setPreview(null);
    setResult(null);
    setError(null);
  }

  async function runDryRun(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;

    setBusy('preview');
    reset();

    const body = new FormData();
    body.set('file', file);

    try {
      const response = await fetch('/api/v1/admin/candidates/dry-run', {
        method: 'POST',
        body,
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'The roster could not be checked'));
        return;
      }
      setPreview(payload as CandidateDryRunResult);
    } catch {
      setError('Network error while uploading. Nothing was created.');
    } finally {
      setBusy(null);
    }
  }

  async function commit() {
    if (!file || !preview) return;

    setBusy('commit');
    setError(null);

    const body = new FormData();
    body.set('file', file);
    /* The bytes that were previewed, not a re-upload. */
    body.set('fingerprint', preview.fingerprint);
    body.set('sendEmail', sendEmail ? 'true' : 'false');

    try {
      const response = await fetch('/api/v1/admin/candidates/commit', {
        method: 'POST',
        body,
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'The enrolment failed'));
        return;
      }

      setResult(payload as CandidateCommitResult);
      setPreview(null);
      router.refresh();
    } catch {
      setError('Network error during enrolment. Check the directory before trying again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <button
        className="btn outline"
        type="button"
        data-testid="bulk-candidates"
        onClick={() => {
          setFile(null);
          reset();
          setOpen(true);
        }}
      >
        <Icon name="upload" size={15} /> Bulk import candidates
      </button>

      <Modal
        title="Bulk import candidates"
        open={open}
        onClose={() => setOpen(false)}
        large
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setOpen(false)}>
              Close
            </button>
            {preview?.ready ? (
              <button
                className="btn primary"
                type="button"
                data-testid="bulk-commit"
                disabled={busy !== null}
                onClick={() => void commit()}
              >
                {busy === 'commit'
                  ? 'Creating…'
                  : `Create ${preview.willCreate} account${preview.willCreate === 1 ? '' : 's'}`}
              </button>
            ) : null}
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid="bulk-error">
            {error}
          </p>
        ) : null}

        {result ? (
          <CredentialPanel result={result} testId="bulk-credentials" />
        ) : (
          <>
            <form onSubmit={runDryRun}>
              <p className="muted">
                A spreadsheet of external candidates for{' '}
                <strong>{orgName || 'your organisation'}</strong>. Three columns —{' '}
                <code>email</code>, <code>fullName</code> and an optional <code>phone</code> —
                matched by <strong>header text, never by position</strong>, so the rest of the
                registry&rsquo;s sheet can stay where it is.
              </p>

              <div className="field">
                <label htmlFor="roster-file">Roster file (.csv or .xlsx)</label>
                <input
                  id="roster-file"
                  type="file"
                  accept={[
                    '.csv',
                    '.xlsx',
                    'text/csv',
                    'application/csv',
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                  ].join(',')}
                  required
                  data-testid="roster-file"
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null);
                    reset();
                  }}
                />
                <span className="field-hint">
                  Macro-enabled (<code>.xlsm</code>) and legacy (<code>.xls</code>) workbooks are
                  not accepted — open one and save the sheet as <code>.xlsx</code> or{' '}
                  <code>CSV UTF-8</code>.
                </span>
              </div>

              <label className="row" style={{ gap: '0.6rem', marginBottom: '0.75rem' }}>
                <input
                  type="checkbox"
                  checked={sendEmail}
                  data-testid="bulk-send-email"
                  onChange={(event) => setSendEmail(event.target.checked)}
                />
                <span>
                  Email each candidate their sign-in details and a link to choose a password
                </span>
              </label>

              <p>
                <button
                  className="btn primary"
                  type="submit"
                  data-testid="bulk-preview"
                  disabled={busy !== null || !file}
                >
                  {busy === 'preview' ? 'Checking…' : 'Check the roster'}
                </button>{' '}
                <a
                  className="btn outline"
                  href="/api/v1/admin/candidates/template"
                  download
                >
                  Template (XLSX)
                </a>{' '}
                <a
                  className="btn outline"
                  href="/api/v1/admin/candidates/template?format=csv"
                  download
                >
                  Template (CSV)
                </a>
              </p>
            </form>

            {preview ? <Preview preview={preview} /> : null}
          </>
        )}
      </Modal>
    </>
  );
}

function Preview({ preview }: { preview: CandidateDryRunResult }) {
  return (
    <div data-testid="bulk-preview-result" style={{ marginTop: '1rem' }}>
      <p>
        <code>{preview.fileName}</code> · sheet <code>{preview.sheetName || '—'}</code> ·{' '}
        <strong>{preview.totalRows}</strong> rows ·{' '}
        <span style={{ color: 'var(--ok)' }} data-testid="bulk-will-create">
          {preview.willCreate} will be created
        </span>
        {preview.willSkip > 0 ? (
          <>
            {' · '}
            <span className="muted" data-testid="bulk-will-skip">
              {preview.willSkip} skipped
            </span>
          </>
        ) : null}
        {preview.invalid > 0 ? (
          <>
            {' · '}
            <span style={{ color: 'var(--danger)' }} data-testid="bulk-invalid">
              {preview.invalid} with errors
            </span>
          </>
        ) : null}
      </p>

      {preview.fileIssues.length > 0 ? (
        <div className="alert" role="alert" data-testid="bulk-file-issues">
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

      {preview.rows.length > 0 ? (
        <div className="table-wrap" style={{ marginTop: '0.75rem' }}>
          <table className="table" data-testid="bulk-rows">
            <thead>
              <tr>
                <th scope="col">Row</th>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Phone</th>
                <th scope="col">What will happen</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row) => (
                <tr key={row.rowNumber} data-testid={`bulk-row-${row.rowNumber}`}>
                  <td>{row.rowNumber}</td>
                  <td>{row.fullName || '—'}</td>
                  <td className="muted">{row.email || '—'}</td>
                  <td className="muted">{row.phone || '—'}</td>
                  <td style={{ color: STATUS_COLOUR[row.status], fontWeight: 600 }}>
                    {STATUS_LABEL[row.status]}
                    {row.issues.length > 0 ? (
                      <ul className="cell-notes">
                        {row.issues.map((issue, index) => (
                          <li key={index} className="muted">
                            {issue.message}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <p className="muted" style={{ marginTop: '0.75rem' }}>
        {preview.ready ? (
          <>
            Nothing has been created yet. An address that already has an account is{' '}
            <strong>skipped and left exactly as it is</strong> — never renamed, never re-roled and
            never given a new password.
          </>
        ) : preview.invalid > 0 ? (
          <>
            Nothing has been created. Fix the rows flagged above and upload the sheet again —
            enrolment does not begin while a row cannot be used at all.
          </>
        ) : (
          <>Nothing in this sheet would create an account.</>
        )}
      </p>
    </div>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
