import type {
  ConsentDecision,
  IdentityGateDecision,
  IdentityVerdict,
  ProctorCaptureKind,
  ProctoringStateView,
  ResolvedProctoring,
} from './types';

/**
 * The gate between the consent screen and the clock (docs/BUILD-SPEC.md §15.1:
 * "the timer starts only after this step completes or is bypassed by policy").
 *
 * Pure, and the single definition of that rule in the system. `start_attempt()`
 * enforces it in SQL and the runner renders from it, but neither of them decides
 * it — the SQL re-states the same four conditions because a boundary that exists
 * in one layer is not a boundary (§5), and a drift between them would show up as
 * a candidate who can see the paper but cannot save an answer.
 */

export interface IdentityState {
  /** Null when the candidate has not been asked yet. */
  consent: ConsentDecision | null;
  idCardCaptured: boolean;
  faceCaptured: boolean;
  verdict: IdentityVerdict;
  /** Set when an invigilator waived the check for this candidate. */
  bypassed: boolean;
}

export const NO_IDENTITY_STATE: IdentityState = {
  consent: null,
  idCardCaptured: false,
  faceCaptured: false,
  verdict: 'pending',
  bypassed: false,
};

const ALLOWED: IdentityGateDecision = {
  allowed: true,
  reason: null,
  message: null,
  alternativeApplies: false,
  missing: [],
};

/**
 * May this attempt's timer start?
 *
 * ## The order of the refusals is the design
 *
 * Pass 5 established that refusal order is part of the message. Here it decides
 * what the candidate is shown at 09:00:
 *
 *   1. **Bypassed** short-circuits everything, including a rejection. An
 *      invigilator standing next to the candidate has better evidence than a
 *      photograph, and a waiver they recorded must not be overridden by a stale
 *      verdict — otherwise the humane path is the one that does not work.
 *   2. **Declined** before **capture required**, because a candidate who said no
 *      must be sent to the alternative rather than asked again for photographs.
 *      Re-prompting somebody who declined is how a "working alternative" quietly
 *      becomes a loop.
 *   3. **Rejected** last, and only once the captures exist, because there is
 *      nothing to reject before then.
 *
 * `verified` is deliberately NOT required. §15.1 puts the invigilator's check on
 * the dashboard "for manual verification" — a human looking at a photograph,
 * which happens on their clock, not the candidate's. Holding six hundred
 * candidates at the consent screen until somebody clicks Verify would turn a
 * safeguard into an outage. Capture gates the start; verification is the audit
 * trail, and a REJECTION stops the paper.
 */
export function identityGate(
  proctoring: ResolvedProctoring,
  state: IdentityState,
): IdentityGateDecision {
  if (!proctoring.identityCheck) return ALLOWED;
  if (state.bypassed) return ALLOWED;

  if (state.consent === null) {
    return {
      allowed: false,
      reason: 'consent_required',
      message:
        'This exam asks you to confirm your identity before the timer starts. ' +
        'Read what is captured and choose whether to continue.',
      alternativeApplies: false,
      missing: missingCaptures(proctoring, state),
    };
  }

  if (state.consent === 'declined') {
    return {
      allowed: false,
      reason: 'consent_declined',
      message: proctoring.declineAlternative,
      alternativeApplies: true,
      missing: [],
    };
  }

  const missing = missingCaptures(proctoring, state);
  if (missing.length > 0) {
    return {
      allowed: false,
      reason: 'capture_required',
      message:
        missing.length === 2
          ? 'Take a photograph of your ID card and a photograph of yourself to continue.'
          : missing[0] === 'id_card'
            ? 'Add a photograph of your ID card to continue.'
            : 'Take a photograph of yourself to continue.',
      alternativeApplies: false,
      missing,
    };
  }

  if (state.verdict === 'rejected') {
    return {
      allowed: false,
      reason: 'identity_rejected',
      message:
        'An invigilator could not confirm your identity from the photographs. ' +
        'Speak to them — they can check in person and let you start.',
      alternativeApplies: false,
      missing: [],
    };
  }

  return ALLOWED;
}

/** Which of the two identity photographs this exam still wants. */
export function missingCaptures(
  proctoring: ResolvedProctoring,
  state: Pick<IdentityState, 'idCardCaptured' | 'faceCaptured'>,
): ProctorCaptureKind[] {
  const missing: ProctorCaptureKind[] = [];
  if (proctoring.requireIdCard && !state.idCardCaptured) missing.push('id_card');
  if (proctoring.requireFace && !state.faceCaptured) missing.push('face');
  return missing;
}

/**
 * May this capture kind be uploaded for this attempt at all?
 *
 * Checked before a byte is stored, so an exam that asks for no face photograph
 * cannot accumulate one through a hand-made request. The database re-checks it;
 * this is the layer that can say why in a sentence.
 */
export function captureAccepted(
  proctoring: ResolvedProctoring,
  kind: ProctorCaptureKind,
  state: Pick<IdentityState, 'consent'>,
): { accepted: true } | { accepted: false; message: string } {
  if (kind === 'proctor_snapshot') {
    if (!proctoring.liveSnapshots) {
      return { accepted: false, message: 'This exam does not take snapshots' };
    }
  } else if (!proctoring.identityCheck) {
    return { accepted: false, message: 'This exam does not ask for an identity check' };
  } else if (kind === 'id_card' && !proctoring.requireIdCard) {
    return { accepted: false, message: 'This exam does not ask for an ID-card photograph' };
  } else if (kind === 'face' && !proctoring.requireFace) {
    return { accepted: false, message: 'This exam does not ask for a face photograph' };
  }

  /**
   * CONSENT FIRST, for every kind including the snapshots.
   *
   * This is the "never silently capture on decline" rule, expressed as a
   * precondition rather than as a screen. A candidate who declined, or who has
   * not been asked, has no accepted capture kind at all — so there is no request
   * sequence, no retry and no stale tab through which an image of them can reach
   * our storage.
   */
  if (state.consent !== 'consented') {
    return {
      accepted: false,
      message:
        state.consent === 'declined'
          ? 'You declined the camera check for this exam, so nothing is captured'
          : 'Consent has not been recorded for this attempt yet',
    };
  }

  return { accepted: true };
}

/** The shape the runner renders from. Assembled here so there is one definition. */
export function proctoringStateView(params: {
  proctoring: ResolvedProctoring;
  state: IdentityState;
  consentAt: string | null;
  capturedAt: string | null;
  verifiedAt: string | null;
  bypassedAt: string | null;
  snapshotCount: number;
  lastSnapshotAt: string | null;
}): ProctoringStateView {
  const { proctoring, state } = params;

  return {
    active: proctoring.active,
    identityCheck: proctoring.identityCheck,
    liveSnapshots: proctoring.liveSnapshots,
    snapshotIntervalSec: proctoring.snapshotIntervalSec,
    retentionDays: proctoring.retentionDays,
    declineAlternative: proctoring.declineAlternative,
    requireIdCard: proctoring.requireIdCard,
    requireFace: proctoring.requireFace,
    consent: state.consent,
    consentAt: params.consentAt,
    idCardCaptured: state.idCardCaptured,
    faceCaptured: state.faceCaptured,
    capturedAt: params.capturedAt,
    verdict: state.verdict,
    verifiedAt: params.verifiedAt,
    bypassedAt: params.bypassedAt,
    snapshotCount: Math.max(0, Math.trunc(params.snapshotCount)),
    lastSnapshotAt: params.lastSnapshotAt,
    gate: identityGate(proctoring, state),
  };
}
