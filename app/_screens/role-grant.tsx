'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';

/**
 * Grant or revoke one person's role — the explicit administrator path (Pass 11).
 *
 * ## Why this is on the student-management screen and nowhere else
 *
 * Pass 11's brief is "an explicit admin action or a verified IdP group claim".
 * The claim half got a table, four layers of refusal and an endpoint; the
 * EXPLICIT half got `POST /api/v1/admin/users/:userId/roles` and no control, so
 * the only way to make somebody a grader, an analyst or an invigilator was a
 * hand-written request. That is also why `analyst` had no console: nobody could
 * be made one. This screen already lists every profile in the organisation with
 * the roles each holds — the roles column is where a change to it belongs.
 *
 * ## What it is not allowed to do
 *
 * It offers the roles a console can meaningfully use, and `super_admin` is
 * absent from the list — deliberately NOT disabled in it. The API will grant
 * `super_admin` to an administrator who asks for it, because the brief says the
 * explicit path is the only one that can; a dropdown is not the place to make
 * that decision, and an option that exists and is refused teaches people the
 * refusal is a setting.
 *
 * The REASON is required by this form though the schema defaults it to empty:
 * "who made this person an examiner, and why" is the question an audit of an
 * exam board actually asks, and a blank answer is no answer. The refusal, the
 * authorisation and the audit row are all `grant_user_role()`'s own.
 */

const ROLES = [
  'org_admin',
  'examiner',
  'reviewer',
  'grader',
  'invigilator',
  'analyst',
  'student',
] as const;

export function RoleGrantButton({
  userId,
  personName,
  held,
}: {
  userId: string;
  personName: string;
  /** The roles this person already holds, so revoking offers only real ones. */
  held: string[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [roleKey, setRoleKey] = useState<string>(ROLES[1]);
  const [revoke, setRevoke] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const choices: string[] = revoke ? held.filter((role) => role !== 'super_admin') : [...ROLES];
  const chosen = choices.includes(roleKey) ? roleKey : (choices[0] ?? '');

  async function submit() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/admin/users/${userId}/roles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          roleKey: chosen,
          scopeType: 'org',
          scopeId: null,
          reason: reason.trim(),
          revoke,
        }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'That change could not be made',
        );
        return;
      }

      setMessage(
        revoke
          ? `Removed ${chosen.replace(/_/gu, ' ')} from ${personName}.`
          : `${personName} now holds ${chosen.replace(/_/gu, ' ')}.`,
      );
      setReason('');
      router.refresh();
    } catch {
      setError('Network error. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        className="btn outline btn-small"
        type="button"
        data-testid={`roles-${userId}`}
        onClick={() => setOpen(true)}
      >
        <Icon name="shield" size={14} /> Roles
      </button>

      <Modal
        title={`Portal access — ${personName}`}
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setOpen(false)}>
              Close
            </button>
            <button
              className="btn primary"
              type="button"
              disabled={busy || chosen === '' || reason.trim() === ''}
              data-testid={`role-apply-${userId}`}
              onClick={() => void submit()}
            >
              {busy ? 'Saving…' : revoke ? 'Revoke this role' : 'Grant this role'}
            </button>
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid={`role-error-${userId}`}>
            {error}
          </p>
        ) : null}
        {message ? (
          <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
            {message}
          </p>
        ) : null}

        <p className="muted">
          Currently holds: {held.length ? held.map((r) => r.replace(/_/gu, ' ')).join(' · ') : 'no role'}.
        </p>

        <div className="field">
          <label htmlFor={`role-action-${userId}`}>Action</label>
          <select
            id={`role-action-${userId}`}
            value={revoke ? 'revoke' : 'grant'}
            onChange={(event) => setRevoke(event.target.value === 'revoke')}
          >
            <option value="grant">Grant a role</option>
            <option value="revoke" disabled={held.length === 0}>
              Revoke a role
            </option>
          </select>
        </div>

        <div className="field">
          <label htmlFor={`role-key-${userId}`}>Role</label>
          <select
            id={`role-key-${userId}`}
            value={chosen}
            data-testid={`role-key-${userId}`}
            onChange={(event) => setRoleKey(event.target.value)}
          >
            {choices.map((role) => (
              <option key={role} value={role}>
                {role.replace(/_/gu, ' ')}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor={`role-reason-${userId}`}>Reason for the audit trail</label>
          <input
            id={`role-reason-${userId}`}
            type="text"
            value={reason}
            maxLength={500}
            data-testid={`role-reason-${userId}`}
            onChange={(event) => setReason(event.target.value)}
          />
          <span className="field-hint">
            Required. An audit of an exam board asks who made this person an examiner and why; a
            blank answer is no answer.
          </span>
        </div>

        <p className="small">
          The grant is scoped to this organisation. Taking authority away is as ordinary and as
          audited as giving it, which is why both are on one form.
        </p>
      </Modal>
    </>
  );
}
