'use client';

import { useState } from 'react';
import type { CandidateCommitResult } from '@/lib/contracts';
import { Icon } from '@/app/_components/icons';
import { credentialCsvText, credentialFileName } from './candidate-credentials';

/**
 * What an administrator sees after accounts are created (parity backlog §E #1).
 *
 * ## The credential file is the path that always works
 *
 * §E #1 asks for provisioning that is demoable with `EMAIL_PROVIDER=none`, and
 * this is how: the commit's response carries one temporary password per
 * created account, and this turns it into a CSV the registry can print, read
 * out, or hand over at a desk. The welcome email is a convenience on top of it,
 * not the thing that makes an account usable.
 *
 * ## It can only be downloaded now
 *
 * The passwords are not written to any table, not put on a queue and not
 * logged — this response is the only copy that will ever exist, and reloading
 * the page loses it. The panel says so, in as many words, beside the button,
 * because an administrator who closes it without downloading has to reset every
 * account instead. Three reminders would be nagging; one, where the decision is
 * taken, is the honest amount.
 */
export function CredentialPanel({
  result,
  testId,
}: {
  result: CandidateCommitResult;
  testId: string;
}) {
  const [downloaded, setDownloaded] = useState(false);

  const credentials = result.credentials;
  const failures = result.outcomes.filter((row) => row.status === 'failed');
  const skips = result.outcomes.filter((row) => row.status === 'skipped');

  function download() {
    const csv = credentialCsvText(credentials, `${window.location.origin}/login`);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = credentialFileName();
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);

    setDownloaded(true);
  }

  return (
    <div data-testid={testId}>
      <p className="notice" role="status">
        <span>
          <strong data-testid={`${testId}-count`}>{result.created}</strong> account
          {result.created === 1 ? '' : 's'} created in{' '}
          <strong>{result.orgName || 'your organisation'}</strong>
          {skips.length > 0 ? `, ${skips.length} skipped` : ''}
          {failures.length > 0 ? `, ${failures.length} failed` : ''}. Each holds the{' '}
          <b>student</b> role and nothing else.
        </span>
      </p>

      {credentials.length > 0 ? (
        <>
          <p className="notice warn">
            <span>
              <strong>Download the credential file now.</strong> These temporary passwords are not
              stored anywhere — not in the database, not in the queue, not in a log. This is the
              only time they can be read, and closing this means resetting every account instead.
            </span>
          </p>

          <p>
            <button
              className="btn primary"
              type="button"
              data-testid={`${testId}-download`}
              onClick={download}
            >
              <Icon name="download" size={15} /> Download credentials (CSV)
            </button>{' '}
            {downloaded ? (
              <span className="muted" data-testid={`${testId}-downloaded`}>
                Saved. Keep it somewhere a password belongs.
              </span>
            ) : null}
          </p>

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Candidate</th>
                  <th scope="col">Username</th>
                  <th scope="col">Temporary password</th>
                </tr>
              </thead>
              <tbody>
                {credentials.map((credential) => (
                  <tr key={credential.userId}>
                    <th scope="row">{credential.fullName}</th>
                    <td className="muted">{credential.email}</td>
                    <td>
                      <code>{credential.tempPassword}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      <p className="muted" style={{ marginTop: '0.75rem' }}>
        {result.emailProvider === 'none'
          ? 'No email provider is configured on this deployment, so nothing was posted to the candidates. Give them the credential file.'
          : `${result.emailsQueued} welcome email${
              result.emailsQueued === 1 ? '' : 's'
            } queued through ${result.emailProvider}. They carry a single-use link to choose a password — never the temporary one above.`}
      </p>

      {skips.length > 0 || failures.length > 0 ? (
        <details style={{ marginTop: '0.75rem' }}>
          <summary className="muted">
            {skips.length + failures.length} row
            {skips.length + failures.length === 1 ? '' : 's'} were not created
          </summary>
          <ul style={{ marginTop: '0.5rem' }}>
            {[...skips, ...failures].map((row) => (
              <li key={`${row.rowNumber}-${row.email}`}>
                <code>{row.email}</code> — {row.reason ?? row.status}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
