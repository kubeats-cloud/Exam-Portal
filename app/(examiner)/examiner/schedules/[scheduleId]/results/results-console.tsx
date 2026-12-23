'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { GradingProgress, ScheduleResultsSummary } from '@/lib/contracts';
import type { AnalyticsResponse } from '@/lib/services/analytics';
import { plural } from '@/app/_components/result-format';
import { readFailure } from '@/app/_screens/exam-save';

/**
 * The staff results console.
 *
 * Two jobs: show where a schedule's results stand, and let someone with the
 * authority release them. It decides neither — the release endpoint checks the
 * caller's roles itself and writes the audit row in the same transaction, so a
 * button rendered to the wrong person still cannot release anything.
 *
 * The confirmation is a real one. Releasing marks is irreversible: a released
 * result cannot be un-released (the database refuses), and the emails go out
 * immediately.
 */

interface Props {
  scheduleId: string;
  summary: ScheduleResultsSummary;
  /** Offered to the roles the server accepts; a reviewer or an analyst only reads. */
  canRelease: boolean;
  canMark: boolean;
  /**
   * How much human marking is outstanding, or null when it cannot be read.
   *
   * Beside the release button on purpose: a release is one-way (the database
   * refuses to clear one) and an attempt awaiting marking has no `results` row
   * at all, so releasing early does not publish a wrong mark — it publishes a
   * SHORTER COHORT, and the person pressing the button has to be able to see
   * that before they do. Pass 8 wrote the endpoint for exactly this and nothing
   * ever read it.
   */
  progress: GradingProgress | null;
  analytics: AnalyticsResponse | null;
  analyticsError: string | null;
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string | number;
  tone?: string | undefined;
}) {
  /*
    Pass 14. The shared `.tile` from the design system, keeping the caller's
    `tone` as an inline colour override — the three callers pass CSS variables
    (`var(--ok)`, `var(--danger)`), which are now KU values, so the tones moved
    with the palette without any caller changing.
  */
  return (
    <div className="panel metric">
      <span className="muted">{label}</span>
      <div className="num" style={tone ? { color: tone } : undefined}>
        {value}
      </div>
    </div>
  );
}

export function ResultsConsole({
  scheduleId,
  summary,
  canRelease,
  canMark,
  progress,
  analytics,
  analyticsError,
}: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function release() {
    setBusy(true);
    setError(null);
    setMessage(null);

    try {
      const response = await fetch(`/api/v1/schedules/${scheduleId}/release-results`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note, sendEmail: true }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(readFailure(payload, response.status));
        return;
      }

      const released = (payload as { released?: number }).released ?? 0;
      setMessage(
        released === 0
          ? 'Nothing left to release — every result on this schedule was already published.'
          : `Released ${released} ${released === 1 ? 'result' : 'results'}. Emails are queued.`,
      );
      setConfirming(false);
      setNote('');
      router.refresh();
    } catch {
      setError('Network error. Nothing was released.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      <section className="panel">
        <h2>Marking</h2>
        <div className="tiles">
          <Stat label="Attempts" value={summary.attempts} />
          <Stat label="Graded" value={summary.graded} />
          <Stat label="Released" value={summary.released} tone="var(--ok)" />
          <Stat
            label="Held"
            value={summary.held}
            tone={summary.held > 0 ? 'var(--warn)' : undefined}
          />
          <Stat label="Emails sent" value={summary.emailsSent} />
          <Stat
            label="Emails failed"
            value={summary.emailsFailed}
            tone={summary.emailsFailed > 0 ? 'var(--danger)' : undefined}
          />
        </div>

        {summary.graded < summary.attempts ? (
          <p className="muted">
            {summary.attempts - summary.graded} attempt
            {summary.attempts - summary.graded === 1 ? ' is' : 's are'} not graded yet. Reload
            the page to see progress.
          </p>
        ) : null}

        {progress === null && canRelease ? (
          <p className="alert" role="alert">
            The marking still to do could not be loaded. Reload the page before you release.
          </p>
        ) : null}

        {progress && progress.attemptsAwaitingMarking > 0 ? (
          <p className="alert" role="status" data-testid="marking-outstanding">
            <strong>
              {progress.attemptsAwaitingMarking} paper
              {progress.attemptsAwaitingMarking === 1 ? '' : 's'} still to be marked by hand
            </strong>{' '}
            ({progress.pending} question{progress.pending === 1 ? '' : 's'}
            {progress.inReview > 0 ? `, ${progress.inReview} being marked` : ''}
            {progress.disputed > 0 ? `, ${progress.disputed} disputed` : ''}). Releasing now leaves
            them out and cannot be undone.{' '}
            {canMark ? <Link href="/examiner/grading">Open the marking queue</Link> : null}
          </p>
        ) : null}

        {!canRelease ? null : confirming ? (
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
            <p>
              <strong>
                Release {summary.held} result{summary.held === 1 ? '' : 's'}?
              </strong>{' '}
              Candidates will see their marks right away. This cannot be undone.
            </p>
            <label className="field">
              <span>Note for the audit trail (optional)</span>
              <input
                type="text"
                value={note}
                maxLength={500}
                onChange={(event) => setNote(event.target.value)}
                placeholder="e.g. released early at the Controller of Examinations' request"
                data-testid="release-note"
              />
            </label>
            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.75rem' }}>
              <button
                className="btn primary"
                type="button"
                disabled={busy}
                onClick={() => void release()}
                data-testid="release-confirm"
              >
                {busy ? 'Releasing…' : 'Yes, release now'}
              </button>
              <button
                className="btn outline"
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            className="btn primary"
            type="button"
            disabled={busy || summary.held === 0}
            onClick={() => setConfirming(true)}
            data-testid="release-results"
          >
            {summary.graded === 0
              ? 'No results to release yet'
              : summary.held === 0
                ? 'All results released'
                : `Release ${plural(summary.held, 'result')} now`}
          </button>
        )}

        {!summary.windowClosed && summary.releasePolicy === 'after_close' ? (
          <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
            Results release automatically when the exam closes. Releasing now shows marks while
            others may still be writing.
          </p>
        ) : null}
      </section>

      <AnalyticsPanel analytics={analytics} error={analyticsError} />
    </>
  );
}

function AnalyticsPanel({
  analytics,
  error,
}: {
  analytics: AnalyticsResponse | null;
  error: string | null;
}) {
  if (error) {
    return (
      <section className="panel">
        <h2>Analytics</h2>
        <p className="alert" role="alert">
          {error}
        </p>
      </section>
    );
  }

  if (!analytics || analytics.status !== 'ready') {
    return (
      <section className="panel" data-testid="analytics-pending">
        <h2>Analytics</h2>
        <p className="muted" style={{ marginBottom: 0 }}>
          {analytics?.status === 'failed'
            ? `The last computation failed: ${analytics.error ?? 'unknown error'}. It has been requeued.`
            : 'Being prepared. Reload in a moment.'}
        </p>
      </section>
    );
  }

  const distribution = analytics.distribution;

  return (
    <>
      {distribution ? (
        <section className="panel" data-testid="analytics-distribution">
          <h2>Score distribution</h2>
          <p className="muted">
            {distribution.count} graded {distribution.count === 1 ? 'result' : 'results'} · mean{' '}
            {distribution.mean} / {distribution.maxTotal} ({distribution.meanPercent}%) · median{' '}
            {distribution.median} · σ {distribution.stdDev} · range {distribution.min}–
            {distribution.max}
          </p>

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Marks</th>
                  <th>Candidates</th>
                  <th style={{ width: '50%' }}>Share</th>
                </tr>
              </thead>
              <tbody>
                {distribution.buckets.map((bucket) => (
                  <tr key={bucket.label}>
                    <td>{bucket.label}</td>
                    <td>{bucket.count}</td>
                    <td>
                      {/* A bar rather than a chart library: one dependency fewer,
                          and it degrades to a readable number without CSS. */}
                      <div className="row">
                        <span aria-hidden="true" style={{ flex: 1 }}>
                          <span
                            style={{
                              display: 'block',
                              height: '0.75rem',
                              width: `${Math.round(bucket.share * 100)}%`,
                              minWidth: bucket.count > 0 ? '2px' : 0,
                              background: 'var(--accent)',
                              borderRadius: '2px',
                            }}
                          />
                        </span>
                        <span className="muted">{Math.round(bucket.share * 1000) / 10}%</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section className="panel" data-testid="analytics-difficulty">
        <h2>Question difficulty</h2>
        <p className="muted">
          Percent correct across every candidate who sat the item. Hardest first. Showing{' '}
          {analytics.items.length} of {analytics.page.total}.
        </p>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Q</th>
                <th>Section</th>
                <th>Correct</th>
                <th>Band</th>
                <th>Blank</th>
                <th>Mean marks</th>
                <th>Sat by</th>
              </tr>
            </thead>
            <tbody>
              {analytics.items.map((item) => (
                <tr key={item.questionVersionId}>
                  <td>{item.position}</td>
                  <td>{item.sectionTitle ?? '—'}</td>
                  <td>{item.percentCorrect}%</td>
                  <td>{item.band.replace(/_/g, ' ')}</td>
                  <td>{Math.round(item.blankRate * 100)}%</td>
                  <td>{item.meanScore}</td>
                  <td>{item.seen}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {analytics.flags.length > 0 ? (
          <p className="muted" style={{ marginBottom: 0 }}>
            Worth a look before the next sitting:{' '}
            {analytics.flags.map((flag) => flag.reason.replace(/_/g, ' ')).join(', ')}.
          </p>
        ) : null}
      </section>
    </>
  );
}
