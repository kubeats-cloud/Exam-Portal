'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * The candidate's exam list and the way into the runner.
 *
 * "Open" calls POST /me/exams/:scheduleId/attempt, which returns the pre-created
 * attempt or builds one on the spot. That is the §6 guarantee in the UI: a
 * candidate assigned after pre-create ran still gets in.
 *
 * Pass 14 turned the table into the reference design's stat tiles + tabs +
 * exam cards. Nothing it decides changed: `windowState` is still the SERVER's
 * verdict on whether the window is open, the button still posts to the same
 * endpoint, and `open-<scheduleId>` is still what it is called.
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

type Bucket = 'available' | 'upcoming' | 'completed';

const TAB_LABEL: Record<Bucket, string> = {
  available: 'Available now',
  upcoming: 'Upcoming',
  completed: 'Completed',
};

const TAB_ORDER: Bucket[] = ['available', 'upcoming', 'completed'];

/**
 * Which tab a row belongs to.
 *
 * A finished sitting is Completed whatever its window is doing, because the
 * candidate's relationship with it is over. A window that closed without an
 * attempt is Completed too — it is in the past, and offering it under
 * "Available now" would be a button that cannot work.
 */
function bucketOf(row: ExamRow): Bucket {
  const finished = row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED';
  if (finished || row.windowState === 'after') return 'completed';
  if (row.windowState === 'open') return 'available';
  return 'upcoming';
}

/**
 * Which tab to open on.
 *
 * "Available now" whenever anything is, because that is what a candidate came
 * for. Otherwise the first tab that has something in it — landing on an empty
 * panel while an exam sits unseen under the next tab is the one failure this
 * screen must not have.
 */
function initialTab(rows: ExamRow[]): Bucket {
  return TAB_ORDER.find((bucket) => rows.some((row) => bucketOf(row) === bucket)) ?? 'available';
}

export function MyExamsList({ rows }: { rows: ExamRow[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Bucket>(() => initialTab(rows));

  const buckets = useMemo(() => {
    const grouped: Record<Bucket, ExamRow[]> = { available: [], upcoming: [], completed: [] };
    for (const row of rows) grouped[bucketOf(row)].push(row);
    return grouped;
  }, [rows]);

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

  const shown = buckets[tab];

  return (
    <>
      {/* The three counts, from the rows already on the page. */}
      <div className="tiles">
        {TAB_ORDER.map((bucket) => (
          <div
            className="tile"
            key={bucket}
            data-tone={bucket === 'available' ? 'accent' : bucket === 'completed' ? 'ok' : 'info'}
          >
            <span className="tile-icon" aria-hidden="true">
              {bucket === 'available' ? '▶' : bucket === 'upcoming' ? '📅' : '✓'}
            </span>
            <span className="tile-value">{buckets[bucket].length}</span>
            <span className="tile-label">{TAB_LABEL[bucket]}</span>
          </div>
        ))}
      </div>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <div className="tabs" role="tablist" aria-label="Exams by availability">
        {TAB_ORDER.map((bucket) => (
          <button
            key={bucket}
            type="button"
            role="tab"
            id={`tab-${bucket}`}
            className="tab"
            aria-selected={tab === bucket}
            aria-controls={`panel-${bucket}`}
            tabIndex={tab === bucket ? 0 : -1}
            onClick={() => setTab(bucket)}
            data-testid={`tab-${bucket}`}
          >
            {TAB_LABEL[bucket]} ({buckets[bucket].length})
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} tabIndex={0}>
        {shown.length === 0 ? (
          <section className="card">
            <p className="muted" style={{ marginBottom: 0 }}>
              {tab === 'available'
                ? 'No exam is open for you right now. One will appear here the moment its window opens.'
                : tab === 'upcoming'
                  ? 'Nothing scheduled yet. An exam appears here once your cohort is assigned to a session.'
                  : 'You have not completed an exam on this portal yet.'}
            </p>
          </section>
        ) : (
          <ul className="exam-cards">
            {shown.map((row) => {
              const isOpen = row.windowState === 'open';
              const isFinal = row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED';
              const inProgress = row.status === 'IN_PROGRESS';

              return (
                <li className="exam-card" key={row.scheduleId}>
                  <div className="exam-card-main">
                    <div className="exam-card-title">
                      <h3>{row.title}</h3>
                      {isFinal ? (
                        <span className="badge" data-tone="ok">
                          {row.status === 'AUTO_SUBMITTED' ? 'Auto-submitted' : 'Submitted'}
                        </span>
                      ) : inProgress ? (
                        <span className="badge" data-tone="warn">
                          In progress
                        </span>
                      ) : isOpen ? (
                        <span className="badge" data-tone="live">
                          Live
                        </span>
                      ) : row.windowState === 'before' ? (
                        <span className="badge" data-tone="info">
                          Scheduled
                        </span>
                      ) : (
                        <span className="badge" data-tone="neutral">
                          Closed
                        </span>
                      )}
                    </div>

                    {row.sessionName ? <p className="muted">{row.sessionName}</p> : null}

                    <dl className="exam-card-meta">
                      <div>
                        <dt>Opens</dt>
                        <dd>{row.opensAtLabel}</dd>
                      </div>
                      <div>
                        <dt>Closes</dt>
                        <dd>
                          {row.closesAtLabel} <span className="muted">{row.timezone}</span>
                        </dd>
                      </div>
                      {row.totalItems > 0 ? (
                        <div>
                          <dt>Paper</dt>
                          <dd>
                            {row.totalItems} questions · {row.totalMarks} marks
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                  </div>

                  <div className="exam-card-action">
                    {isFinal ? (
                      <span className="muted">No action needed</span>
                    ) : (
                      <button
                        className="btn"
                        type="button"
                        disabled={busy !== null || !isOpen}
                        aria-busy={busy === row.scheduleId}
                        onClick={() => void open(row)}
                        data-testid={`open-${row.scheduleId}`}
                      >
                        {busy === row.scheduleId
                          ? 'Opening…'
                          : inProgress
                            ? 'Resume'
                            : 'Start'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}
