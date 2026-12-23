import { ButtonLink, MetaTag, StatusBadge } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { plural } from '@/app/_components/result-format';
import { isFinished, statusLabelOf, type ExamRow } from './_data';

/**
 * The exam card grid — the prototype's `examCards()`.
 *
 * Icon chip and status badge on one row, the title and its code under them, a
 * date line, a time-and-duration line, the delivery and question-count chips,
 * and one button pinned to the bottom of the card by `.exam-card>div:last-child`.
 * That is the reference's own markup and its own order.
 *
 * ## The button is a link, not a fetch
 *
 * The reference's card opens a demo screen. Here it goes to the examination's
 * detail page, which is where the readiness checks start — the thing that
 * actually creates and opens an attempt is one deliberate action on that page,
 * not a card in a grid. A completed sitting links to its result instead.
 *
 * Presentational. `windowState` and `status` are the server's verdicts, handed
 * down; nothing here reads a clock.
 */
export function ExamCards({ rows }: { rows: ExamRow[] }) {
  return (
    <div className="grid g3">
      {rows.map((row) => {
        const status = statusLabelOf(row);
        const done = isFinished(row);

        return (
          <div className="panel exam-card" key={row.scheduleId}>
            <div className="row between">
              <div className="metric-icon" aria-hidden="true">
                <Icon name="file" />
              </div>
              <StatusBadge variant={status.variant} dot={status.label === 'Live'}>
                {status.label}
              </StatusBadge>
            </div>

            <div>
              <h3>{row.title}</h3>
              <small>{[row.code, row.sessionName].filter(Boolean).join(' · ')}</small>
            </div>

            <div className="row">
              <span className="muted" aria-hidden="true">
                <Icon name="calendar" size={16} />
              </span>
              {row.opensDate}
            </div>

            <div className="row">
              <span className="muted" aria-hidden="true">
                <Icon name="clock" size={16} />
              </span>
              {row.opensTime}
              {row.durationMin > 0 ? ` · ${row.durationMin} min` : ''}
            </div>

            <div className="row wrap">
              <MetaTag>{row.delivery}</MetaTag>
              {row.totalItems > 0 ? (
                <StatusBadge variant="info">{plural(row.totalItems, 'question')}</StatusBadge>
              ) : null}
            </div>

            <div>
              {done && row.attemptId ? (
                <ButtonLink
                  href={`/student/results/${row.attemptId}`}
                  variant="secondary"
                  data-testid={`result-${row.scheduleId}`}
                >
                  View result
                </ButtonLink>
              ) : (
                <ButtonLink
                  href={`/student/exams/${row.scheduleId}`}
                  variant="secondary"
                  data-testid={`details-${row.scheduleId}`}
                >
                  View examination
                </ButtonLink>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
