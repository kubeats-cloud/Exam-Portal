/**
 * Proctoring vocabulary (docs/BUILD-SPEC.md §15.1 — Pass 9).
 *
 * Everything here is a TYPE or a CONSTANT; the decisions live in ./policy.ts,
 * ./identity.ts and ./snapshots.ts, pure like the rest of the engine.
 *
 * ## What this module will never contain
 *
 * Any notion of a FACE. §15.1 is explicit — "snapshots, not continuous video; no
 * face-geometry/biometric processing by default" — and this pass reads that as
 * "none at all". Nothing here measures, compares, matches or scores an image.
 * The engine decides *when* a photograph is taken and *whether the paper may
 * start*; a human being decides whether the person in it is the candidate. That
 * is also what makes the module honest under the DPDP Act 2023: we collect two
 * photographs and some timestamps, and we derive no biometric template from
 * either, so there is none to leak, none to repurpose and none to be wrong.
 */

/**
 * The three things a proctored exam can capture, and nothing else.
 *
 *   id_card           one photograph of a document the candidate holds
 *   face              one photograph of the candidate, taken at the same desk
 *   proctor_snapshot  a periodic still during the sitting
 *
 * Kept as a closed set because every layer below — the mime gate, the bucket,
 * the RLS predicates, the retention sweeper — is written per kind. A fourth kind
 * is a deliberate act, not a string someone passes in.
 */
export type ProctorCaptureKind = 'id_card' | 'face' | 'proctor_snapshot';

export const PROCTOR_CAPTURE_KINDS: readonly ProctorCaptureKind[] = [
  'id_card',
  'face',
  'proctor_snapshot',
];

/** The two captures the start-of-exam identity check consists of. */
export const IDENTITY_CAPTURE_KINDS: readonly ProctorCaptureKind[] = ['id_card', 'face'];

/**
 * What the candidate said when asked.
 *
 * There is no third value and no default. An attempt with no row has not been
 * asked yet; an attempt with `declined` was asked and said no, which is a
 * recorded fact and not an absence — it is the thing that proves we did not
 * capture anyway.
 */
export type ConsentDecision = 'consented' | 'declined';

export const CONSENT_DECISIONS: readonly ConsentDecision[] = ['consented', 'declined'];

/** A human's judgement on the identity captures. */
export type IdentityVerdict = 'pending' | 'verified' | 'rejected';

export const IDENTITY_VERDICTS: readonly IdentityVerdict[] = ['pending', 'verified', 'rejected'];

/**
 * `exam_versions.settings_jsonb.proctoring`.
 *
 * snake_case, like its `integrity` neighbour and for the same reason: a
 * published exam version is frozen, so the keys cannot be re-spelled afterwards.
 * `lib/contracts` accepts the camelCase spellings on input and normalises here.
 *
 * **Every switch is OFF by default.** §15.1 requires the live-proctoring module
 * to be "off by default and disableable per exam/jurisdiction", and the identity
 * check is a per-exam toggle; an exam version that says nothing about proctoring
 * therefore captures nothing, which is the only safe reading of silence when the
 * subject is photographing people.
 */
export interface ProctoringSettings {
  /** Collect an ID-card photograph and a webcam face photograph before the timer starts. */
  identity_check: boolean;
  /** Take periodic stills during the sitting. Independent of the above. */
  live_snapshots: boolean;
  /** Seconds between stills. Only meaningful when `live_snapshots` is on. */
  snapshot_interval_sec: number;
  /**
   * How long a capture is kept before the retention sweeper destroys it.
   *
   * "Short, configurable retention" (§15.1). The default is deliberately short
   * enough to be defensible to a candidate and long enough to survive an appeal
   * window plus a holiday.
   */
  retention_days: number;
  /**
   * What a candidate who DECLINES is told to do instead.
   *
   * Required to be non-empty when `identity_check` is on, by
   * `validateProctoringSettings`. A consent request with no alternative is not a
   * consent request — it is a demand with a politeness setting, and the DPDP
   * Act's "freely given" is not satisfied by one. The default names the
   * invigilated lab because that is the alternative a university always has.
   */
  decline_alternative: string;
  /** Require the ID-card photograph (the face photograph is the other half). */
  require_id_card: boolean;
  require_face: boolean;
}

export const DEFAULT_PROCTORING_SETTINGS: ProctoringSettings = {
  identity_check: false,
  live_snapshots: false,
  snapshot_interval_sec: 300,
  retention_days: 30,
  decline_alternative:
    'Report to the invigilator to sit this exam at an invigilated lab machine instead. ' +
    'Declining a camera check will not affect your marks.',
  require_id_card: true,
  require_face: true,
};

/**
 * Bounds, enforced at both ends and for opposite reasons.
 *
 * The MINIMUM interval stops an exam being configured into continuous video by
 * arithmetic — §15.1 draws that line, and "a still every two seconds" is on the
 * wrong side of it however it is spelled. The MAXIMUM stops a setting that
 * pretends to proctor and never fires.
 */
export const MIN_SNAPSHOT_INTERVAL_SEC = 60;
export const MAX_SNAPSHOT_INTERVAL_SEC = 1800;

/** One day to thirteen weeks. Anything longer is not "short retention". */
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 90;

export const MAX_DECLINE_ALTERNATIVE_LENGTH = 1000;

/**
 * The settings as they actually apply.
 *
 * There is no tier gate here, unlike `resolveIntegrity`: proctoring is not a
 * tier, it is two switches. What resolution does do is make the DEPENDENT
 * settings coherent — a snapshot interval on an exam with snapshots off is not
 * a policy, and reporting one would invite a caller to act on it.
 */
export interface ResolvedProctoring {
  /** True when either switch is on: the module is doing something at all. */
  active: boolean;
  identityCheck: boolean;
  liveSnapshots: boolean;
  /** Null when `liveSnapshots` is off, so there is nothing to misread. */
  snapshotIntervalSec: number | null;
  retentionDays: number;
  declineAlternative: string;
  requireIdCard: boolean;
  requireFace: boolean;
}

/**
 * What the runner is told about where this attempt stands.
 *
 * Carries no storage key, no asset id and no hash — the candidate's browser
 * learns that a capture exists, not where it lives.
 */
export interface ProctoringStateView {
  active: boolean;
  identityCheck: boolean;
  liveSnapshots: boolean;
  snapshotIntervalSec: number | null;
  retentionDays: number;
  declineAlternative: string;
  requireIdCard: boolean;
  requireFace: boolean;
  /** Null until the candidate has answered the consent question. */
  consent: ConsentDecision | null;
  consentAt: string | null;
  idCardCaptured: boolean;
  faceCaptured: boolean;
  capturedAt: string | null;
  verdict: IdentityVerdict;
  verifiedAt: string | null;
  /** Set when an invigilator waived the check for this candidate. */
  bypassedAt: string | null;
  /** Stills recorded so far, so the runner can show what has been taken. */
  snapshotCount: number;
  /** Server time of the most recent still, for the next-due calculation. */
  lastSnapshotAt: string | null;
  /** The gate: may the timer start? */
  gate: IdentityGateDecision;
}
/**
 * Why the timer may not start yet, in the order the candidate meets them.
 *
 *   consent_required    nobody has been asked
 *   consent_declined    asked, said no — the alternative route applies
 *   capture_required    consented, photographs still outstanding
 *   identity_rejected   an invigilator looked and said this is not the candidate
 */
export type IdentityGateReason =
  | 'consent_required'
  | 'consent_declined'
  | 'capture_required'
  | 'identity_rejected';

export interface IdentityGateDecision {
  /** May `start_attempt()` proceed? */
  allowed: boolean;
  reason: IdentityGateReason | null;
  /** A sentence for the candidate. Never a code. */
  message: string | null;
  /** True when the only way forward is the non-camera route. */
  alternativeApplies: boolean;
  /** Which captures are still missing, for the capture screen to ask for. */
  missing: ProctorCaptureKind[];
}
