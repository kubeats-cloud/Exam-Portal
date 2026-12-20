'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Card, MetaTag, StatusBadge } from '@/app/_components/kit';
import { CalendarIcon, ClockIcon, FileTextIcon } from '@/app/_components/icons';

/**
 * The candidate's exam list and the way into the runner.
 *
 * "Open" calls POST /me/exams/:scheduleId/attempt, which returns the pre-created
 * attempt or builds one on the spot. That is the §6 guarantee in the UI: a
 * candidate assigned after pre-create ran still gets in.
 *
 * The KU rebuild restyled the tabs and the cards to the reference's "My
 * examinations" screen. Nothing it decides changed: `windowState` is still the
 * SERVER's verdict on whether the window is open, the button still posts to the
 * same endpoint, and `open-<scheduleId>` is still what it is called.
 */

export interface ExamRow {
  scheduleId: string;
  attemptId: string | null;
  title: string;
  sessionName: string;
  opensAtLabel: string;
  closesAtLabel: string;
  /** Date parts in the exam's own zone, for the card and the schedule rail. */
  opensDay: string;
  opensMonth: string;
  opensTime: string;
  opensDate: string;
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
  const finished =
    row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED' || row.status === 'NEEDS_MANUAL';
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
      <div className="section-head">
        <h2>My examinations</h2>
        <p>Review scheduled assessments and completed attempts.</p>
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
          <Card>
            <p className="empty-note">
              {tab === 'available'
                ? 'No exam is open for you right now. One will appear here the moment its window opens.'
                : tab === 'upcoming'
                  ? 'Nothing scheduled yet. An exam appears here once your cohort is assigned to a session.'
                  : 'You have not completed an exam on this portal yet.'}
            </p>
          </Card>
        ) : (
          <ul className="exam-cards">
            {shown.map((row) => {
              const isOpen = row.windowState === 'open';
              const isFinal =
                row.status === 'SUBMITTED' ||
                row.status === 'AUTO_SUBMITTED' ||
                row.status === 'NEEDS_MANUAL';
              const inProgress = row.status === 'IN_PROGRESS';

              return (
                <li className="exam-card" key={row.scheduleId}>
                  <div className="exam-card-head">
                    <span className="exam-card-icon" aria-hidden="true">
                      <FileTextIcon size="1.1rem" />
                    </span>
                    {isFinal ? (
                      <StatusBadge variant="success">
                        {row.status === 'AUTO_SUBMITTED' ? 'Auto-submitted' : 'Completed'}
                      </StatusBadge>
                    ) : inProgress ? (
                      <StatusBadge variant="warning">In progress</StatusBadge>
                    ) : isOpen ? (
                      <StatusBadge variant="danger" dot>
                        Live
                      </StatusBadge>
                    ) : row.windowState === 'before' ? (
                      <StatusBadge variant="success">Upcoming</StatusBadge>
                    ) : (
                      <StatusBadge>Closed</StatusBadge>
                    )}
                  </div>

                  <h3>{row.title}</h3>
                  {row.sessionName ? <p className="exam-card-sub">{row.sessionName}</p> : null}

                  <p className="exam-card-line">
                    <CalendarIcon size="1rem" />
                    {row.opensDate}
                  </p>
                  <p className="exam-card-line">
                    <ClockIcon size="1rem" />
                    {row.opensTime} · {row.timezone}
                  </p>

                  <div className="exam-card-tags">
                    {row.totalItems > 0 ? <MetaTag>{row.totalItems} questions</MetaTag> : null}
                    {row.totalMarks > 0 ? <MetaTag>{row.totalMarks} marks</MetaTag> : null}
                  </div>

                  <div className="exam-card-action">
                    {isFinal ? (
                      <span className="muted">Closes {row.closesAtLabel}</span>
                    ) : (
                      <Button
                        variant={isOpen ? 'primary' : 'secondary'}
                        disabled={busy !== null || !isOpen}
                        aria-busy={busy === row.scheduleId}
                        onClick={() => void open(row)}
                        data-testid={`open-${row.scheduleId}`}
                      >
                        {busy === row.scheduleId
                          ? 'Opening…'
                          : inProgress
                            ? 'Resume examination'
                            : isOpen
                              ? 'Start examination'
                              : 'View examination'}
                      </Button>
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
