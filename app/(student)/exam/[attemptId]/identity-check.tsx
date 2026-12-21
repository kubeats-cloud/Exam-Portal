'use client';

import { useRef, useState } from 'react';
import type { ProctoringStateView } from '@/lib/engine';
import { CameraCapture } from '@/app/_components/camera-capture';
import { ExamBrandBar } from '@/app/_components/brand';
import { PreExamSteps } from './components';

/**
 * The start-of-exam identity check (docs/BUILD-SPEC.md §15.1 — Pass 9).
 *
 * Two screens in one component, because they are one decision followed by its
 * consequence:
 *
 *   1. **Consent.** What is captured, why, how long it is kept, who can see it,
 *      and a working alternative if the candidate would rather not.
 *   2. **Capture.** Only reachable after a consent, and only for the
 *      photographs this exam actually asks for.
 *
 * It decides nothing. `proctoring.gate` comes from `lib/engine` via the server,
 * `start_attempt()` refuses a paper whose check is outstanding, and every write
 * path in Postgres checks consent before it will store a byte. What this file
 * owns is the WORDING — which, for a consent screen, is most of the substance.
 *
 * ## Why the copy is this specific
 *
 * The DPDP Act 2023 requires consent to be informed, specific and freely given,
 * and §15.1 asks for "explicit consent copy". Each of those words is a concrete
 * requirement on a screen:
 *
 *   * informed — it says what is captured and what is NOT (no video, no face
 *     matching), and names the retention period from the exam's own settings
 *     rather than in the abstract;
 *   * specific — it describes this exam's configuration, so a paper with the
 *     identity check and no snapshots does not ask for snapshot consent;
 *   * freely given — Decline is a button of the same weight as Continue, and it
 *     leads somewhere real. A screen whose refusal path is a dead end is not
 *     asking.
 */
export function IdentityCheck({
  proctoring,
  scheduleName,
  candidateName,
  onConsent,
  onCapture,
  onStart,
  starting,
  fatal,
}: {
  proctoring: ProctoringStateView;
  scheduleName: string;
  candidateName: string;
  onConsent: (decision: 'consented' | 'declined') => Promise<void>;
  onCapture: (kind: 'id_card' | 'face', file: File) => Promise<string | null>;
  onStart: () => Promise<void>;
  starting: boolean;
  fatal: string | null;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const retention = proctoring.retentionDays;

  async function consent(decision: 'consented' | 'declined') {
    setBusy(decision);
    setError(null);
    try {
      await onConsent(decision);
    } finally {
      setBusy(null);
    }
  }

  async function capture(kind: 'id_card' | 'face', file: File) {
    setBusy(kind);
    setError(null);
    try {
      const message = await onCapture(kind, file);
      if (message) setError(message);
    } finally {
      setBusy(null);
    }
  }

  /* --- the declined route ------------------------------------------------- */

  /**
   * Shown when the candidate said no.
   *
   * It is not an error screen and it does not offer a "change your mind" button
   * on this page — the alternative is the route now, and sending somebody back
   * round the consent loop is how a working alternative turns into pressure.
   * They can still change their mind by telling the invigilator, which is said
   * here and which is also the path an invigilator can act on (a waiver, or a
   * lab machine).
   */
  if (proctoring.consent === 'declined') {
    return (
      <main className="shell" style={{ maxWidth: '44rem' }} data-testid="identity-declined">
        <ExamBrandBar />

        <div className="topbar">
          <div>
            <h1>{scheduleName || 'Examination'}</h1>
            <p className="muted">{candidateName}</p>
          </div>
        </div>

        <PreExamSteps current="identity" identityStep />

        <section className="panel">
          <h2>You have declined the camera check</h2>
          <p>
            <strong>Nothing has been captured.</strong> No photograph of you or of your ID card has
            been taken or stored, and none will be.
          </p>
          <p data-testid="identity-alternative">{proctoring.declineAlternative}</p>
          <p className="muted" style={{ marginBottom: 0 }}>
            Declining does not affect your marks. If you would rather continue with the camera
            check after all, tell the invigilator — they can reopen it for you or let you start
            without it.
          </p>
        </section>
      </main>
    );
  }

  /* --- the consent screen ------------------------------------------------- */

  if (proctoring.consent === null) {
    return (
      <main className="shell" style={{ maxWidth: '44rem' }} data-testid="identity-consent">
        <ExamBrandBar />

        <div className="topbar">
          <div>
            <h1>{scheduleName || 'Examination'}</h1>
            <p className="muted">{candidateName}</p>
          </div>
        </div>

        <PreExamSteps current="identity" identityStep />

        <section className="panel">
          <h2>Before you begin: identity check</h2>
          <p>
            This exam asks you to confirm who you are before the timer starts. Please read this
            carefully — you can decline, and there is another way to sit the exam if you do.
          </p>

          <h3>What is captured</h3>
          <ul>
            {proctoring.requireIdCard ? (
              <li>
                <strong>One photograph of your ID card</strong> — you can take it with the camera or
                choose a photo already on this device.
              </li>
            ) : null}
            {proctoring.requireFace ? (
              <li>
                <strong>One photograph of you</strong>, taken with this machine&apos;s camera.
              </li>
            ) : null}
            {proctoring.liveSnapshots ? (
              <li>
                <strong>Still photographs during the exam</strong>, about every{' '}
                {Math.round((proctoring.snapshotIntervalSec ?? 0) / 60)} minute
                {Math.round((proctoring.snapshotIntervalSec ?? 0) / 60) === 1 ? '' : 's'}, from the
                same camera.
              </li>
            ) : null}
          </ul>

          <h3>What is not</h3>
          <ul>
            <li>
              <strong>No video and no sound</strong> are recorded at any point — still photographs
              only.
            </li>
            <li>
              <strong>No face recognition or face measurement of any kind.</strong> The photographs
              are looked at by a member of staff. Nothing is compared automatically, and no
              biometric record of you is created.
            </li>
            <li>
              Your camera is only open while a photograph is being taken, and closes straight
              afterwards.
            </li>
          </ul>

          <h3>Why, who sees it, and for how long</h3>
          <ul>
            <li>
              <strong>Why:</strong> so the university can confirm that the person sitting this exam
              is the candidate it is awarded to.
            </li>
            <li>
              <strong>Who:</strong> the invigilators and reviewers for this exam session. Nobody
              marking your answers can see them — marking is blind.
            </li>
            <li>
              <strong>How long:</strong> {retention} day{retention === 1 ? '' : 's'} from the moment
              each photograph is taken, then they are deleted automatically. You can ask for them to
              be deleted sooner.
            </li>
          </ul>

          {fatal ? (
            <p className="alert" role="alert">
              {fatal}
            </p>
          ) : null}
          {error ? (
            <p className="alert" role="alert" data-testid="identity-error">
              {error}
            </p>
          ) : null}

          <div className="modal-footer" style={{ marginTop: '1.5rem' }}>
            <button
              className="btn outline"
              type="button"
              disabled={busy !== null}
              data-testid="consent-decline"
              onClick={() => void consent('declined')}
            >
              {busy === 'declined' ? 'Recording…' : 'No — I do not consent'}
            </button>
            <button
              className="btn primary"
              type="button"
              disabled={busy !== null}
              data-testid="consent-accept"
              onClick={() => void consent('consented')}
            >
              {busy === 'consented' ? 'Recording…' : 'I consent — continue'}
            </button>
          </div>

          <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
            Declining will not affect your marks. {proctoring.declineAlternative}
          </p>
        </section>
      </main>
    );
  }

  /* --- the capture screen ------------------------------------------------- */

  const needsIdCard = proctoring.requireIdCard && !proctoring.idCardCaptured;
  const needsFace = proctoring.requireFace && !proctoring.faceCaptured;
  const done = !needsIdCard && !needsFace;

  return (
    <main className="shell" style={{ maxWidth: '44rem' }} data-testid="identity-capture">
      <ExamBrandBar />

      <div className="topbar">
        <div>
          <h1>{scheduleName || 'Examination'}</h1>
          <p className="muted">{candidateName}</p>
        </div>
      </div>

      <PreExamSteps current="identity" identityStep />

      {proctoring.verdict === 'rejected' ? (
        <p className="alert" role="alert" data-testid="identity-rejected">
          An invigilator could not confirm your identity from the photographs. Speak to them — they
          can check in person and let you start. You can also take the photographs again below.
        </p>
      ) : null}

      {fatal ? (
        <p className="alert" role="alert">
          {fatal}
        </p>
      ) : null}
      {error ? (
        <p className="alert" role="alert" data-testid="identity-error">
          {error}
        </p>
      ) : null}

      {proctoring.requireIdCard ? (
        <section className="panel" data-testid="capture-id-card" data-done={proctoring.idCardCaptured}>
          <h2>1. Your ID card {proctoring.idCardCaptured ? '✓' : ''}</h2>
          {proctoring.idCardCaptured ? (
            <p className="muted">
              A photograph of your ID card has been received. You can replace it if it is unclear.
            </p>
          ) : (
            <p>
              Hold your university ID card so the photograph and the name are readable, and take the
              picture — or choose a photo of it from this device.
            </p>
          )}

          <CameraCapture
            disabled={busy !== null}
            facingMode="environment"
            openLabel="Open the camera for the card"
            shootLabel="Take the card photo"
            testIdPrefix="idcard-camera"
            onCapture={(file) => capture('id_card', file)}
          />

          <p style={{ marginTop: '0.75rem', marginBottom: 0 }}>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              style={{ display: 'none' }}
              data-testid="idcard-file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void capture('id_card', file);
              }}
            />
            <button
              className="btn outline"
              type="button"
              disabled={busy !== null}
              data-testid="idcard-choose"
              onClick={() => fileRef.current?.click()}
            >
              {busy === 'id_card' ? 'Uploading…' : 'Choose a photo instead'}
            </button>
          </p>
        </section>
      ) : null}

      {proctoring.requireFace ? (
        <section className="panel" data-testid="capture-face" data-done={proctoring.faceCaptured}>
          <h2>
            {proctoring.requireIdCard ? '2. ' : '1. '}A photograph of you{' '}
            {proctoring.faceCaptured ? '✓' : ''}
          </h2>
          {proctoring.faceCaptured ? (
            <p className="muted">
              Your photograph has been received. You can take it again if it is unclear.
            </p>
          ) : (
            <p>Look at the camera and take one photograph. Nothing else is recorded.</p>
          )}

          <CameraCapture
            disabled={busy !== null}
            facingMode="user"
            openLabel="Open the camera"
            shootLabel="Take my photo"
            testIdPrefix="face-camera"
            onCapture={(file) => capture('face', file)}
          />
        </section>
      ) : null}

      <section className="panel">
        <h2>{done ? 'Ready' : 'Not finished yet'}</h2>
        {done ? (
          <p>
            Both photographs have been received. An invigilator will check them — you do not have to
            wait for that, and you can start now.
          </p>
        ) : (
          <p className="muted" data-testid="identity-outstanding">
            {proctoring.gate.message ??
              'Take the photographs above to continue. Tell the invigilator if the camera will not open.'}
          </p>
        )}

        <button
          className="btn primary"
          type="button"
          disabled={!done || starting || busy !== null}
          data-testid="identity-continue"
          onClick={() => void onStart()}
        >
          {starting ? 'Starting…' : 'Continue to the exam'}
        </button>

        <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
          If the camera will not work on this machine, tell the invigilator. They can let you start
          without it — you will not be penalised.
        </p>
      </section>
    </main>
  );
}
