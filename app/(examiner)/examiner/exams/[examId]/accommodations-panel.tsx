'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { readFailure } from '@/app/_screens/exam-save';

/**
 * Accommodations — a candidate's extra-time multiplier for one examination
 * (Pass 2, BUILD-SPEC §9).
 *
 * ## Why this screen did not exist until the integration pass
 *
 * `accommodations`, its RLS, its CHECK constraint, `upsertAccommodation()` and
 * `PUT`/`GET /api/v1/exams/:id/accommodations` were all built in Pass 2, and
 * `start_attempt()` has read the multiplier on every exam since Pass 3 — the
 * engine computes `duration × multiplier` and Postgres derives both timestamps
 * from one `now()`. Everything worked except that nobody could set one. A
 * disability provision that exists in the schema and not on a screen is a
 * provision the university cannot actually make.
 *
 * ## Why it lives on the EXAM and not on the sitting
 *
 * The table's unique key is `(user_id, exam_id)`, deliberately: a provision
 * belongs to a candidate and a paper, not to one window of it. A candidate
 * reassigned to the afternoon sitting keeps their extra time without anybody
 * remembering to copy it, and a resit of the same exam carries it too.
 *
 * ## What it does not decide
 *
 * Nothing. The multiplier's bounds are a CHECK constraint, who may set one is
 * RLS on `accommodations`, and the arithmetic is the engine's. A candidate id
 * typed here that the caller may not reach is refused by the database.
 */

export interface AccommodationRow {
  id: string;
  userId: string;
  userName: string;
  timeMultiplier: number;
  note: string;
}

export function AccommodationsPanel({
  examId,
  candidates,
  rows: stored,
  canEdit,
}: {
  examId: string;
  /** Everyone this examiner can see, so a provision is picked and not typed. */
  candidates: Array<{ id: string; name: string }>;
  /**
   * The provisions in force, read on the SERVER by the page. Not fetched on
   * mount: the page is already reading this exam under the caller's own
   * permissions, a second round trip from the browser would answer the same
   * question later, and `router.refresh()` re-runs the server read after a write
   * so the list cannot disagree with the database.
   */
  rows: AccommodationRow[];
  /** A reviewer reads provisions and cannot set one. */
  canEdit: boolean;
}) {
  // "Set to standard" keeps the row at 1x for the record. It is not in force.
  const rows = stored.filter((row) => row.timeMultiplier !== 1);
  const router = useRouter();
  const [userId, setUserId] = useState(candidates[0]?.id ?? '');
  const [multiplier, setMultiplier] = useState('1.25');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function save(body: { userId: string; timeMultiplier: number; note: string }) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/exams/${examId}/accommodations`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readFailure(payload, response.status));
        return;
      }

      setMessage(
        body.timeMultiplier === 1
          ? 'Set back to the standard duration.'
          : `Saved. This candidate gets ${body.timeMultiplier}× the normal time.`,
      );
      setNote('');
      router.refresh();
    } catch {
      setError('Network error. Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" data-testid="accommodations-panel">
      <div className="panel-head">
        <h2>Accommodations</h2>
        <span className="badge gray">{rows.length} in force</span>
      </div>

      {error ? (
        <p className="alert" role="alert" data-testid="accommodation-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <div className="empty">No candidate has extra time on this examination.</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Candidate</th>
                <th>Extra time</th>
                <th>Note</th>
                {canEdit ? <th /> : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} data-testid={`accommodation-${row.userId}`}>
                  <td>{row.userName}</td>
                  <td>
                    <b>{row.timeMultiplier}&times;</b>
                  </td>
                  <td className={row.note ? 'muted cell-text' : 'muted'}>{row.note || '—'}</td>
                  {canEdit ? (
                    <td>
                      <button
                        className="btn outline btn-small"
                        type="button"
                        disabled={busy}
                        data-testid={`accommodation-clear-${row.userId}`}
                        onClick={() =>
                          void save({
                            userId: row.userId,
                            timeMultiplier: 1,
                            // Why the provision ended is as worth recording as why
                            // it started; the row is kept at 1x rather than deleted.
                            note: 'Provision withdrawn',
                          })
                        }
                      >
                        Set to standard
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!canEdit ? null : candidates.length === 0 ? (
        <p className="muted spaced">
          {/* An examiner can see provisions but not the directory (RLS), so say who can. */}
          Only an organisation administrator can add extra time. Ask one to set it up.
        </p>
      ) : (
        <div className="spaced">
          <h3>Grant extra time</h3>
          <label className="field" htmlFor="accommodation-user">
            <span>Candidate</span>
            <select
              id="accommodation-user"
              value={userId}
              data-testid="accommodation-user"
              onChange={(event) => setUserId(event.target.value)}
            >
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field" htmlFor="accommodation-multiplier">
            <span>Time multiplier</span>
            <input
              id="accommodation-multiplier"
              type="number"
              min={1}
              max={3}
              step={0.05}
              value={multiplier}
              data-testid="accommodation-multiplier"
              onChange={(event) => setMultiplier(event.target.value)}
            />
            <span className="field-hint">From 1 to 3. For example, 1.25 gives 25% extra time.</span>
          </label>

          <label className="field" htmlFor="accommodation-note">
            <span>
              Note <span className="muted">optional</span>
            </span>
            <input
              id="accommodation-note"
              type="text"
              maxLength={1000}
              value={note}
              data-testid="accommodation-note"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>

          <button
            className="btn primary"
            type="button"
            disabled={busy || userId === '' || Number.isNaN(Number(multiplier))}
            data-testid="accommodation-save"
            onClick={() =>
              void save({
                userId,
                timeMultiplier: Number(multiplier),
                note: note.trim(),
              })
            }
          >
            {busy ? 'Saving…' : 'Save provision'}
          </button>
        </div>
      )}

      <div className="spaced">
        <p className="small">
          <Icon name="clock" size={14} /> Extra time is added automatically every time this
          candidate sits this exam.
        </p>
      </div>
    </section>
  );
}
