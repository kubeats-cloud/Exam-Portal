import { BRAND_ASSETS } from './brand';
import { Card, FAQAccordion, InfoNote } from './kit';
import { Icon } from './icons';

/**
 * The help centre — the prototype's `help()`, shared by the student and the
 * invigilator exactly as it is there.
 *
 * The campus banner (`.help-campus`: a 34% photograph beside the copy), then a
 * panel of frequently asked questions as native `<details>`, then how to reach
 * a human. The reference's own layout.
 *
 * ## The answers describe THIS portal
 *
 * The reference's answers end "in this prototype, responses are held locally".
 * They are rewritten here to say what the real system does — the outbox, the
 * server-owned clock, the capture hand-off, the warning policy — because a help
 * page that describes a demo is worse than no help page: it is wrong at exactly
 * the moment somebody needs it.
 *
 * Presentational. The FAQ is static copy; nothing here reads a session.
 */

const STUDENT_FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: 'How do I verify my identity?',
    a: (
      <>
        <p>
          When an examination asks for it, the readiness steps inside the exam window take you
          through consent and then two photographs: your university identity card and a live
          photograph of your face. Both are taken by your own browser and stored privately; an
          invigilator compares them by eye.
        </p>
        <p>
          No face recognition, face geometry or biometric template is computed at any point. If you
          would rather not be photographed, Decline is offered with the same weight as Continue and
          your examination department&rsquo;s stated alternative is shown.
        </p>
      </>
    ),
  },
  {
    q: 'What if my internet disconnects?',
    a: (
      <p>
        Keep answering. Every answer is written to this browser&rsquo;s own storage before it is
        sent, and the queue drains automatically when the connection returns — a reconnect sends
        everything that was held, in order. The clock is the server&rsquo;s, so time lost offline
        is not time added; if the disruption was long enough to matter, an invigilator can extend
        or reopen the attempt.
      </p>
    ),
  },
  {
    q: 'How do phone uploads work?',
    a: (
      <p>
        On a question that accepts photographs, the runner shows a QR code. Scanning it opens a
        single-use page on your phone that can upload to <em>that question only</em>. The link
        expires, is consumed the first time it is used successfully, and carries no session — so it
        gives your phone permission to add one answer page and nothing else.
      </p>
    ),
  },
  {
    q: 'What happens if I receive a warning?',
    a: (
      <p>
        Acknowledge it and return to the examination. The portal counts qualifying events — leaving
        the examination window, exiting full screen — against the limit your examination sets, and
        the count is kept by the server rather than the browser. Passing the limit either suspends
        the attempt for review or is flagged for an invigilator, depending on the policy shown in
        your examination&rsquo;s instructions. Genuine technical interruptions are reviewed by a
        human, not treated as misconduct automatically.
      </p>
    ),
  },
  {
    q: 'How do I recover a submitted attempt?',
    a: (
      <p>
        A submitted attempt is final and cannot be reopened by you. If something went wrong, quote
        the submission reference on your receipt to your examination coordinator — an invigilator
        can reopen an attempt where the circumstances justify it, and every reopening is recorded
        in the audit log with its reason.
      </p>
    ),
  },
  {
    q: 'When do I get my result?',
    a: (
      <p>
        When your examiner releases it. Auto-marked questions are scored as soon as you submit;
        papers with written or uploaded answers wait for a marker. Until a result is released it
        does not appear in My results at all — the portal holds no partial score for you to see.
      </p>
    ),
  },
];

const INVIGILATOR_FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: 'A candidate has been suspended. What can I do?',
    a: (
      <p>
        Open the sitting&rsquo;s live board, inspect the candidate&rsquo;s integrity timeline, and
        either reopen the attempt or leave it suspended for the examiner. Every action asks for a
        reason, and the reason is written to the audit log beside your name — it is the record an
        appeal turns on, so write it for someone who was not in the room.
      </p>
    ),
  },
  {
    q: 'A candidate cannot sign in.',
    a: (
      <p>
        Repeated failures lock an account and IP pair for a backing-off period. The live board has
        an unlock action for exactly this: use it once you have identified the candidate in person.
        The lock is per account <em>and</em> per address, because a lab shares one address and
        locking the room is never the right answer.
      </p>
    ),
  },
  {
    q: 'A candidate lost connection or their machine failed.',
    a: (
      <p>
        Pause the attempt. The clock stops, the candidate&rsquo;s answers stay where they are, and
        resuming gives the paused time back — to the whole paper and to each open section. If they
        have already run out of time, extend or reopen instead.
      </p>
    ),
  },
  {
    q: 'How do I verify an identity capture?',
    a: (
      <p>
        Identity verification shows the identity card and the live photograph side by side. Compare
        them yourself and approve, reject, or waive. A rejection stops the paper; a waiver overrides
        everything, including a rejection, because an invigilator standing next to the candidate has
        better evidence than a photograph.
      </p>
    ),
  },
  {
    q: 'What is NOT monitored?',
    a: (
      <p>
        There is no video recording, no audio, no screen capture, no keystroke logging and no face
        matching. The portal records the browser signals an examination&rsquo;s policy counts, and
        periodic still photographs where the examination asks for them and the candidate consented.
        Anything beyond that would need a third-party proctoring provider, which this deployment
        does not have.
      </p>
    ),
  },
];

export function HelpCentre({ audience }: { audience: 'student' | 'invigilator' }) {
  const isStudent = audience === 'student';

  return (
    <>
      <div className="help-campus">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={BRAND_ASSETS.campusDay} alt="Karnavati University campus" />
        <div>
          <h2>{isStudent ? 'Before your examination' : 'Running an examination'}</h2>
          <p>
            {isStudent
              ? 'Review readiness checks, answer uploads and examination integrity requirements.'
              : 'Pause, extend, reopen and unlock — and what each of those does to a candidate’s clock.'}
          </p>
        </div>
      </div>

      <Card title="Frequently asked questions">
        <FAQAccordion items={isStudent ? STUDENT_FAQ : INVIGILATOR_FAQ} />
      </Card>

      <div className="spaced">
        <Card title="Still need help?">
          <div className="grid g2">
            <div className="check-row">
              <div>
                <b>During an examination</b>
                <p className="small">
                  {isStudent
                    ? 'Raise your hand or call your invigilator. They can pause your attempt, extend your time, or reopen it — nobody outside the hall can do any of those.'
                    : 'Contact the examination coordinator for the sitting. Only an examiner can release results or re-mark a paper.'}
                </p>
              </div>
              <Icon name="shield" />
            </div>
            <div className="check-row">
              <div>
                <b>Outside an examination</b>
                <p className="small">
                  Your examination coordinator handles schedules, eligibility and results. The
                  university IT help desk handles sign-in and password problems.
                </p>
              </div>
              <Icon name="mail" />
            </div>
          </div>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="help" />}>
              This portal has no support inbox of its own, and deliberately so: an examination
              question that goes to a ticket queue is answered after the examination. Everything
              urgent is handled by the person invigilating your hall.
            </InfoNote>
          </div>
        </Card>
      </div>
    </>
  );
}
