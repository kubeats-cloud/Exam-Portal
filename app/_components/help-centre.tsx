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
          If the exam asks for it, you take two photographs before starting: your ID card and
          yourself. An invigilator compares them.
        </p>
        <p>
          No face recognition is used. You can decline, and you will be shown another way to sit the
          exam.
        </p>
      </>
    ),
  },
  {
    q: 'What if my internet disconnects?',
    a: (
      <p>
        Keep answering. Your answers are saved on this device and sent when you reconnect. The clock
        keeps running, so tell your invigilator if you lose a lot of time.
      </p>
    ),
  },
  {
    q: 'How do phone uploads work?',
    a: (
      <p>
        Scan the QR code shown with the question, then take the photo on your phone. Each code works
        once, for that question only.
      </p>
    ),
  },
  {
    q: 'What happens if I receive a warning?',
    a: (
      <p>
        Close the message and return to your exam. Leaving the exam window or full screen counts as
        a warning, and too many can end your exam. Tell your invigilator if it was a technical
        problem.
      </p>
    ),
  },
  {
    q: 'How do I recover a submitted attempt?',
    a: (
      <p>
        You cannot reopen it yourself. Give the reference on your receipt to your examination
        coordinator.
      </p>
    ),
  },
  {
    q: 'When do I get my result?',
    a: (
      <p>
        When your examiner releases it. Written and uploaded answers take longer because a person
        marks them.
      </p>
    ),
  },
];

const INVIGILATOR_FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: 'A candidate has been suspended. What can I do?',
    a: (
      <p>
        Open the live board, check what happened, then reopen the exam or leave it for the examiner.
        Give a clear reason, as it is kept on record.
      </p>
    ),
  },
  {
    q: 'A candidate cannot sign in.',
    a: (
      <p>
        Too many failed attempts lock the account for a short time. Check who they are, then use
        Unlock on the live board.
      </p>
    ),
  },
  {
    q: 'A candidate lost connection or their machine failed.',
    a: (
      <p>
        Pause their exam. Resuming gives the time back. If their time has already run out, use
        Extend or Reopen.
      </p>
    ),
  },
  {
    q: 'How do I verify an identity capture?',
    a: (
      <p>
        Compare the ID card with the live photograph, then confirm, reject or waive. Rejecting stops
        the exam; waiving always lets them start.
      </p>
    ),
  },
  {
    q: 'What is NOT monitored?',
    a: (
      <p>
        Video, sound, screens and typing are never recorded, and there is no face matching. The
        portal records leaving the exam, blocked copy or paste and, where used, occasional
        photographs.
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
                    ? 'Raise your hand or call your invigilator.'
                    : 'Contact the examination coordinator for the sitting.'}
                </p>
              </div>
              <Icon name="shield" />
            </div>
            <div className="check-row">
              <div>
                <b>Outside an examination</b>
                <p className="small">
                  Examination coordinator: schedules and results. IT help desk: sign-in and
                  passwords.
                </p>
              </div>
              <Icon name="mail" />
            </div>
          </div>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="help" />}>
              For anything urgent, speak to the invigilator in your hall.
            </InfoNote>
          </div>
        </Card>
      </div>
    </>
  );
}
