'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { CandidateCommitResult } from '@/lib/contracts';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';
import { CredentialPanel } from './candidate-credentials-panel';

/**
 * Add one candidate (parity backlog §E #1).
 *
 * ## Why this button exists, when the screen used to say it never would
 *
 * The note beside it said candidates are provisioned by the university
 * directory or on first institutional sign-in, "which is why there is no Add
 * button here". That is the right default for a university's own students and
 * the wrong answer for the case this portal is asked to serve: an EXTERNAL
 * candidate sitting an entrance or a certification paper, who has no
 * university address and will never appear in the directory or at the identity
 * provider. Before this, enrolling one meant a developer and a SQL console.
 *
 * ## What it is not allowed to do
 *
 * It creates a CANDIDATE: one role, `student`, on one scope, the
 * administrator's own organisation. The role key is a literal in
 * `provision_candidate()` rather than a parameter, so there is no field on this
 * form — or argument behind it — that an elevation could travel in. Making
 * somebody an examiner stays on the Roles control in the same table, where it
 * records its reason.
 *
 * Presentation only. The authorisation, the organisation, the role grant and
 * the audit row are all the server's; this collects three fields and renders
 * what comes back.
 */
export function AddCandidateButton({ orgName }: { orgName: string }) {
  const router = useRouter();

  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [sendEmail, setSendEmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CandidateCommitResult | null>(null);

  function reset() {
    setEmail('');
    setFullName('');
    setPhone('');
    setError(null);
    setResult(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);

    try {
      const response = await fetch('/api/v1/admin/candidates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          fullName: fullName.trim(),
          phone: phone.trim(),
          sendEmail,
        }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'The candidate could not be created'));
        return;
      }

      const body = payload as CandidateCommitResult;
      setResult(body);

      const outcome = body.outcomes[0];
      if (outcome && outcome.status !== 'created') {
        setError(outcome.reason ?? 'Nothing was created.');
      }

      /* The directory behind the dialog is a server read; re-run it. */
      router.refresh();
    } catch {
      setError('Network error. Nothing was created.');
    } finally {
      setBusy(false);
    }
  }

  const created = result?.created ?? 0;

  return (
    <>
      <button
        className="btn primary"
        type="button"
        data-testid="add-candidate"
        onClick={() => {
          reset();
          setOpen(true);
        }}
      >
        <Icon name="plus" size={15} /> Add candidate
      </button>

      <Modal
        title="Add a candidate"
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setOpen(false)}>
              Close
            </button>
            {created === 0 ? (
              <button
                className="btn primary"
                type="button"
                data-testid="add-candidate-submit"
                disabled={busy || email.trim() === '' || fullName.trim() === ''}
                onClick={() => void submit()}
              >
                {busy ? 'Creating…' : 'Create the account'}
              </button>
            ) : (
              <button
                className="btn outline"
                type="button"
                data-testid="add-candidate-another"
                onClick={reset}
              >
                Add another
              </button>
            )}
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid="add-candidate-error">
            {error}
          </p>
        ) : null}

        {created > 0 && result ? (
          <CredentialPanel result={result} testId="add-candidate-credentials" />
        ) : (
          <>
            <p className="muted">
              For an external candidate with no {orgName ? `${orgName} ` : 'university '}
              address. The account is created in <strong>{orgName || 'your organisation'}</strong>{' '}
              and holds the <strong>student</strong> role and nothing else.
            </p>

            <div className="field">
              <label htmlFor="candidate-name">Full name</label>
              <input
                id="candidate-name"
                type="text"
                value={fullName}
                maxLength={200}
                autoComplete="off"
                data-testid="candidate-name"
                onChange={(event) => setFullName(event.target.value)}
              />
              <span className="field-hint">
                As it should appear on the attendance sheet and the marksheet.
              </span>
            </div>

            <div className="field">
              <label htmlFor="candidate-email">Email address</label>
              <input
                id="candidate-email"
                type="email"
                value={email}
                maxLength={254}
                autoComplete="off"
                data-testid="candidate-email"
                onChange={(event) => setEmail(event.target.value)}
              />
              <span className="field-hint">
                This is also the username. An address that already has an account is reported, never
                overwritten.
              </span>
            </div>

            <div className="field">
              <label htmlFor="candidate-phone">Phone number (optional)</label>
              <input
                id="candidate-phone"
                type="tel"
                value={phone}
                maxLength={32}
                autoComplete="off"
                data-testid="candidate-phone"
                onChange={(event) => setPhone(event.target.value)}
              />
              <span className="field-hint">
                Ordinary contact details — how an invigilator reaches them on the morning of the
                paper. It is not a second factor and nothing is sent to it.
              </span>
            </div>

            <label className="row" style={{ gap: '0.6rem', marginTop: '0.75rem' }}>
              <input
                type="checkbox"
                checked={sendEmail}
                data-testid="candidate-send-email"
                onChange={(event) => setSendEmail(event.target.checked)}
              />
              <span>
                Email them their sign-in details and a link to choose a password
                <span className="muted">
                  {' '}
                  — a no-op if this deployment has no email provider configured; the credential
                  file below always works.
                </span>
              </span>
            </label>
          </>
        )}
      </Modal>
    </>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
