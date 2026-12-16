import type { MyResultRow, SectionScoreView } from '@/lib/contracts';
import { formatMarks, inZone } from './result-format';

/**
 * Shared result presentation, used by the receipt and by the portal.
 *
 * Presentational only: it renders what it is handed. Whether a score exists at
 * all was decided in Postgres — a held result never reaches this component with
 * a number in it — so nothing here hides anything, and nothing here can be
 * persuaded to reveal anything.
 *
 * No `'use client'` directive, deliberately. Nothing here uses state, an effect
 * or an event handler, so these render as Server Components on the portal pages
 * and as part of the client bundle inside the receipt — one definition of what a
 * result looks like, rendered wherever it is needed. Marking the file
 * client-only would also make its helpers uncallable from the server, which is
 * exactly how this was first got wrong.
 */

/** The headline figure. */
export function ScoreHeadline({
  total,
  maxTotal,
  percent,
}: {
  total: number | null;
  maxTotal: number;
  percent: number | null;
}) {
  if (total === null) {
    return (
      <p className="muted" data-testid="result-score-hidden">
        Your result has been released. This exam does not publish a numeric score.
      </p>
    );
  }

  return (
    <p
      style={{ fontSize: '2rem', fontWeight: 700, margin: '0.25rem 0' }}
      data-testid="result-score"
      data-total={total}
      data-max-total={maxTotal}
    >
      {formatMarks(total)}{' '}
      <span style={{ fontSize: '1.1rem', fontWeight: 400, color: 'var(--muted)' }}>
        / {formatMarks(maxTotal)}
        {percent === null ? null : ` · ${percent}%`}
      </span>
    </p>
  );
}

export function SectionBreakdown({ sections }: { sections: SectionScoreView[] }) {
  if (sections.length === 0) return null;

  return (
    <div className="table-scroll" data-testid="result-sections">
      <table>
        <caption className="muted" style={{ captionSide: 'top', textAlign: 'left' }}>
          Section breakdown
        </caption>
        <thead>
          <tr>
            <th>Section</th>
            <th>Marks</th>
            <th>Attempted</th>
            <th>Fully correct</th>
          </tr>
        </thead>
        <tbody>
          {sections.map((section) => (
            <tr key={section.sectionId ?? section.title}>
              <td>{section.title}</td>
              <td>
                {formatMarks(section.score)} / {formatMarks(section.maxMarks)}
              </td>
              <td>
                {section.answered} of {section.items}
              </td>
              <td>{section.correct}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The whole released result: headline, counts, breakdown. */
export function ReleasedResult({ result }: { result: MyResultRow }) {
  return (
    <>
      <ScoreHeadline total={result.total} maxTotal={result.maxTotal} percent={result.percent} />

      <p className="muted" style={{ marginTop: 0 }}>
        {result.answered} of {result.itemCount} questions attempted · {result.correct} fully correct
        · {result.unanswered} left blank
      </p>

      <SectionBreakdown sections={result.sections} />
    </>
  );
}

/**
 * The held state.
 *
 * Says when, if that is knowable. Under a `manual` policy it is not, and saying
 * "soon" would be a promise the system cannot keep.
 */
export function HeldResult({
  expectedAt,
  timezone,
  message,
}: {
  expectedAt: string | null;
  timezone: string;
  message: string;
}) {
  return (
    <div data-testid="result-held">
      <p style={{ marginBottom: '0.25rem' }}>{message}</p>
      {expectedAt ? (
        <p className="muted" style={{ marginTop: 0 }}>
          Expected after {inZone(expectedAt, timezone)} ({timezone}).
        </p>
      ) : null}
    </div>
  );
}
