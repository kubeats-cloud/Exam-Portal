'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { CohortStatus, CohortSummary } from '@/lib/contracts';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';

/**
 * The write half of cohort management (parity backlog §E #2).
 *
 * ## What these controls decide
 *
 * Nothing. `cohorts_insert_staff`, `cohorts_update_staff`,
 * `cohort_members_insert_staff` and `cohort_members_delete_staff` decide, in
 * Postgres, for every request. The screen that renders these hides them from a
 * role that cannot use them — a courtesy, in the same spirit as `canOffer()` —
 * and a button rendered to the wrong person still changes nothing.
 *
 * ## Everything they are given was read on the SERVER
 *
 * The cohort list, the membership and the candidate directory all arrive as
 * props from a Server Component reading under the caller's own session, and
 * `router.refresh()` after each write re-runs that read. No `useEffect` +
 * `fetch` on mount: the page is already reading these rows under the right
 * permissions, and a browser round trip would answer the same question later
 * and let the screen disagree with the database.
 */

export interface DirectoryEntry {
  id: string;
  fullName: string;
  isStudent: boolean;
  status: string;
}

export interface MemberEntry {
  userId: string;
  fullName: string | null;
  addedAt: string;
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}

/* ---------------------------------------------------------------------------
 * Create
 * ------------------------------------------------------------------------ */

/** The create panel. A name, and whether it starts active or archived. */
export function CreateCohortPanel() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [status, setStatus] = useState<CohortStatus>('active');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch('/api/v1/cohorts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), status }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'That cohort could not be created'));
        return;
      }

      setMessage(`Created “${name.trim()}”. Add candidates to it below.`);
      setName('');
      router.refresh();
    } catch {
      setError('Network error. Nothing was created.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Create a cohort</h2>
      </div>

      {error ? (
        <p className="alert" role="alert" data-testid="cohort-create-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      <div className="grid g2 spaced">
        <label className="field" htmlFor="cohort-name">
          <span>Cohort name</span>
          <input
            id="cohort-name"
            type="text"
            value={name}
            maxLength={120}
            placeholder="BTech CSE 2026 — Section B"
            data-testid="cohort-name"
            onChange={(event) => setName(event.target.value)}
          />
          <span className="field-hint">
            Unique within your organisation. This is the name the schedule picker shows.
          </span>
        </label>

        <label className="field" htmlFor="cohort-status">
          <span>Status</span>
          <select
            id="cohort-status"
            value={status}
            data-testid="cohort-status"
            onChange={(event) => setStatus(event.target.value === 'archived' ? 'archived' : 'active')}
          >
            <option value="active">Active — offered when scheduling</option>
            <option value="archived">Archived — kept, not offered</option>
          </select>
        </label>
      </div>

      <button
        className="btn primary"
        type="button"
        disabled={busy || name.trim() === ''}
        data-testid="cohort-create"
        onClick={() => void submit()}
      >
        <Icon name="plus" size={17} />
        {busy ? 'Creating…' : 'Create cohort'}
      </button>
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Rename / archive
 * ------------------------------------------------------------------------ */

/**
 * Rename, archive or restore one cohort.
 *
 * There is no Delete, and the dialog says why rather than showing a disabled
 * one: `assignments.cohort_id` cascades, so deleting a cohort would silently
 * un-assign every sitting it is on. A control that cannot do what it appears to
 * do is worse than no control (the prototype port's rule); a control that CAN,
 * destructively and invisibly, is worse still.
 */
export function CohortRowActions({ cohort }: { cohort: CohortSummary }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(cohort.name);
  const [status, setStatus] = useState<CohortStatus>(cohort.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = name.trim() !== cohort.name || status !== cohort.status;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/cohorts/${cohort.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(name.trim() !== cohort.name ? { name: name.trim() } : {}),
          ...(status !== cohort.status ? { status } : {}),
        }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'That change could not be made'));
        return;
      }

      setOpen(false);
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
        data-testid={`cohort-edit-${cohort.id}`}
        onClick={() => {
          setName(cohort.name);
          setStatus(cohort.status);
          setError(null);
          setOpen(true);
        }}
      >
        <Icon name="edit" size={14} /> Rename / archive
      </button>

      <Modal
        title={`Cohort — ${cohort.name}`}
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
              disabled={busy || !changed || name.trim() === ''}
              data-testid={`cohort-save-${cohort.id}`}
              onClick={() => void submit()}
            >
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid={`cohort-error-${cohort.id}`}>
            {error}
          </p>
        ) : null}

        <div className="field">
          <label htmlFor={`cohort-rename-${cohort.id}`}>Name</label>
          <input
            id={`cohort-rename-${cohort.id}`}
            type="text"
            value={name}
            maxLength={120}
            data-testid={`cohort-rename-${cohort.id}`}
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor={`cohort-set-status-${cohort.id}`}>Status</label>
          <select
            id={`cohort-set-status-${cohort.id}`}
            value={status}
            data-testid={`cohort-set-status-${cohort.id}`}
            onChange={(event) =>
              setStatus(event.target.value === 'archived' ? 'archived' : 'active')
            }
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
          </select>
          <span className="field-hint">
            Archiving keeps the cohort and everybody in it, and stops offering it when a sitting is
            scheduled. It is reversible: last year&rsquo;s section still names who sat last
            year&rsquo;s paper.
          </span>
        </div>

        {cohort.assignmentCount > 0 ? (
          <p className="notice warn">
            <Icon name="alert" />
            <span>
              This cohort is assigned to {cohort.assignmentCount}{' '}
              {cohort.assignmentCount === 1 ? 'sitting' : 'sittings'}. Archiving does{' '}
              <strong>not</strong> un-assign it — candidates already assigned still sit the paper.
              Remove the assignment on the sitting itself if that is what you mean.
            </span>
          </p>
        ) : null}

        <p className="small">
          There is no Delete here. <code>assignments.cohort_id</code> cascades, so deleting a cohort
          would silently remove it from every scheduled sitting — including one that opens tomorrow
          — and leave any attempt already created behind with nothing explaining why. Un-assigning a
          sitting is a decision about an exam and belongs on the schedule, where it is audited as
          such.
        </p>
      </Modal>
    </>
  );
}

/* ---------------------------------------------------------------------------
 * Members
 * ------------------------------------------------------------------------ */

/**
 * Add and remove members.
 *
 * The picker is drawn from the candidate directory THE CALLER CAN SEE.
 * `profiles_select_org_admin` is the only policy returning somebody else's
 * profile, so for an examiner it is empty — and the panel names the role that
 * can populate it rather than only saying that it is empty (the accommodations
 * panel's precedent). The membership itself is still shown, by id, because who
 * is in a cohort an examiner may schedule is a fact they are entitled to.
 */
export function CohortMembersButton({
  cohort,
  members,
  directory,
}: {
  cohort: CohortSummary;
  members: MemberEntry[];
  directory: DirectoryEntry[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const alreadyIn = useMemo(() => new Set(members.map((row) => row.userId)), [members]);

  const candidates = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return directory
      .filter((entry) => !alreadyIn.has(entry.id))
      .filter(
        (entry) =>
          needle === '' ||
          entry.fullName.toLowerCase().includes(needle) ||
          entry.id.startsWith(needle),
      )
      .slice(0, 100);
  }, [directory, alreadyIn, query]);

  async function add() {
    if (picked.length === 0) return;
    setBusy('add');
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/cohorts/${cohort.id}/members`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userIds: picked }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'Those candidates could not be added'));
        return;
      }

      const added = (payload as { added?: number }).added ?? 0;
      const already = (payload as { alreadyMembers?: number }).alreadyMembers ?? 0;
      setMessage(
        added === 0
          ? `Everybody you chose was already in this cohort (${already}).`
          : `Added ${added} ${added === 1 ? 'candidate' : 'candidates'}${
              already > 0 ? `; ${already} already in it` : ''
            }.`,
      );
      setPicked([]);
      router.refresh();
    } catch {
      setError('Network error. Nobody was added.');
    } finally {
      setBusy(null);
    }
  }

  async function remove(userId: string) {
    setBusy(userId);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/cohorts/${cohort.id}/members/${userId}`, {
        method: 'DELETE',
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readError(payload, 'That candidate could not be removed'));
        return;
      }

      setMessage('Removed.');
      router.refresh();
    } catch {
      setError('Network error. Nobody was removed.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <button
        className="btn outline btn-small"
        type="button"
        data-testid={`cohort-members-${cohort.id}`}
        onClick={() => {
          setError(null);
          setMessage(null);
          setPicked([]);
          setOpen(true);
        }}
      >
        <Icon name="users" size={14} /> Members ({cohort.memberCount})
      </button>

      <Modal
        title={`Members — ${cohort.name}`}
        open={open}
        large
        onClose={() => setOpen(false)}
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setOpen(false)}>
              Close
            </button>
            <button
              className="btn primary"
              type="button"
              disabled={busy !== null || picked.length === 0}
              data-testid={`cohort-member-add-${cohort.id}`}
              onClick={() => void add()}
            >
              {busy === 'add'
                ? 'Adding…'
                : `Add ${picked.length || ''} ${picked.length === 1 ? 'candidate' : 'candidates'}`}
            </button>
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid={`cohort-member-error-${cohort.id}`}>
            {error}
          </p>
        ) : null}
        {message ? (
          <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
            {message}
          </p>
        ) : null}

        <h3>In this cohort</h3>
        {members.length === 0 ? (
          <div className="empty">Nobody is in this cohort yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Candidate</th>
                  <th scope="col">Added</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {members.map((row) => (
                  <tr key={row.userId} data-testid={`cohort-member-${cohort.id}-${row.userId}`}>
                    <td>
                      <b>{row.fullName ?? row.userId.slice(0, 8)}</b>
                      {row.fullName ? (
                        <>
                          <br />
                          <small>{row.userId.slice(0, 8)}</small>
                        </>
                      ) : (
                        <>
                          <br />
                          <small>name not visible to your roles</small>
                        </>
                      )}
                    </td>
                    <td className="muted">{new Date(row.addedAt).toISOString().slice(0, 10)}</td>
                    <td>
                      <button
                        className="btn outline btn-small"
                        type="button"
                        disabled={busy !== null}
                        data-testid={`cohort-member-remove-${cohort.id}-${row.userId}`}
                        onClick={() => void remove(row.userId)}
                      >
                        {busy === row.userId ? 'Removing…' : 'Remove'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="line" />

        <h3>Add from the candidate directory</h3>
        {directory.length === 0 ? (
          <div className="notice">
            <Icon name="lock" />
            <span>
              Your roles cannot read the candidate directory, so there is nobody to pick from here.{' '}
              <code>profiles_select_org_admin</code> is the only policy that returns somebody
              else&rsquo;s profile — an <strong>organisation administrator</strong> can add members
              to this cohort. You can still create, rename and archive cohorts, and see who is in
              them.
            </span>
          </div>
        ) : (
          <>
            <div className="search spaced">
              <Icon name="search" size={17} />
              <input
                type="search"
                placeholder="Search by name"
                aria-label="Search the candidate directory"
                value={query}
                data-testid={`cohort-member-search-${cohort.id}`}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>

            {candidates.length === 0 ? (
              <div className="empty">
                {query.trim() === ''
                  ? 'Everybody in the directory is already in this cohort.'
                  : 'No candidate matches that search.'}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Add</th>
                      <th scope="col">Candidate</th>
                      <th scope="col">Account</th>
                    </tr>
                  </thead>
                  <tbody>
                    {candidates.map((entry) => (
                      <tr key={entry.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Add ${entry.fullName || entry.id}`}
                            checked={picked.includes(entry.id)}
                            data-testid={`cohort-pick-${cohort.id}-${entry.id}`}
                            onChange={(event) =>
                              setPicked((current) =>
                                event.target.checked
                                  ? [...current, entry.id]
                                  : current.filter((id) => id !== entry.id),
                              )
                            }
                          />
                        </td>
                        <td>
                          <b>{entry.fullName || 'Unnamed'}</b>
                          <br />
                          <small>{entry.id.slice(0, 8)}</small>
                        </td>
                        <td>
                          <span className={entry.isStudent ? 'badge blue' : 'badge gray'}>
                            {entry.isStudent ? 'student' : 'no student role'}
                          </span>{' '}
                          <span className={entry.status === 'active' ? 'badge green' : 'badge amber'}>
                            {entry.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <p className="small">
              Anyone in the directory can be added — eligibility for a sitting is the cohort, and a
              staff account sitting a paper to check it is an ordinary thing to want. The badges say
              which accounts hold the student role so that is a deliberate choice rather than a
              surprise.
            </p>
          </>
        )}
      </Modal>
    </>
  );
}
