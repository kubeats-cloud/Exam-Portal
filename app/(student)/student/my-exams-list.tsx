'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * The candidate's exam list and the way into the runner.
 *
 * "Open" calls POST /me/exams/:scheduleId/attempt, which returns the pre-created
 * attempt or builds one on the spot. That is the §6 guarantee in the UI: a
 * candidate assigned after pre-create ran still gets in.
 */

export interface ExamRow {
  scheduleId: string;
  attemptId: string | null;
  title: string;
  sessionName: string;
  opensAtLabel: string;
  closesAtLabel: string;
  timezone: string;
  status: string | null;
  totalItems: number;
  totalMarks: number;
  /**
   * Whether the window is open, decided SERVER-side.
   *
   * The server owns exam time (docs/BUILD-SPEC.md §1), so the list does not
   * consult the device clock to decide whether a candidate may start — and the
   * start endpoint re-checks regardless. It also keeps this component pure.
   */
  windowState: 'before' | 'open' | 'after';
}

export function MyExamsList({ rows }: { rows: ExamRow[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function open(row: ExamRow) {
    setBusy(row.scheduleId);
    setError(null);

    try {
      // Resolve or build the attempt, then hand over to the runner.
      const response = await fetch(`/api/v1/me/exams/${row.scheduleId}/attempt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'Could not open this exam',
        );
        return;
      }

      const attemptId = (payload as { attemptId?: string }).attemptId;
      if (attemptId) router.push(`/exam/${attemptId}`);
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(null);
    }
  }

  if (rows.length === 0) {
    return (
      <section className="card">
        <h2>Upcoming exams</h2>
        <p className="muted">
          Nothing scheduled for you. An exam will appear here once your cohort is assigned to a
          session.
        </p>
      </section>
    );
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card">
        <h2>Upcoming exams</h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Exam</th>
                <th>Opens</th>
                <th>Closes</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const isOpen = row.windowState === 'open';
                const isFinal = row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED';

                return (
                  <tr key={row.scheduleId}>
                    <td>
                      <strong>{row.title}</strong>
                      {row.sessionName ? (
                        <>
                          <br />
                          <span className="muted">{row.sessionName}</span>
                        </>
                      ) : null}
                    </td>
                    <td>{row.opensAtLabel}</td>
                    <td>
                      {row.closesAtLabel}
                      <br />
                      <span className="muted">{row.timezone}</span>
                    </td>
                    <td>
                      {isFinal ? (
                        <span style={{ color: 'var(--ok)' }}>
                          {row.status === 'AUTO_SUBMITTED' ? 'Auto-submitted' : 'Submitted'}
                        </span>
                      ) : row.status === 'IN_PROGRESS' ? (
                        <span style={{ color: 'var(--warn)' }}>In progress</span>
                      ) : isOpen ? (
                        'Open now'
                      ) : row.windowState === 'before' ? (
                        'Not open yet'
                      ) : (
                        'Closed'
                      )}
                    </td>
                    <td>
                      {isFinal ? (
                        <span className="muted">—</span>
                      ) : (
                        <button
                          className="btn"
                          type="button"
                          style={{ minHeight: '2.2rem', padding: '0.25rem 0.9rem' }}
                          disabled={busy !== null || !isOpen}
                          onClick={() => void open(row)}
                          data-testid={`open-${row.scheduleId}`}
                        >
                          {busy === row.scheduleId
                            ? 'Opening…'
                            : row.status === 'IN_PROGRESS'
                              ? 'Resume'
                              : 'Start'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
