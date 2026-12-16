import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Proctoring and identity capture (Pass 9 — docs/BUILD-SPEC.md §15.1).
 *
 * Three images at most per candidate per sitting, plus a bounded series of
 * stills, all in a PRIVATE bucket with no policy for any session. Nothing in
 * this file carries a storage key: a capture is addressed by its id, and the
 * only way to bytes is a 302 to a short-lived signed URL that the server mints
 * after re-authorising the request.
 *
 * ## Why these contracts are so narrow
 *
 * Every field here is personal data of the most sensitive kind this system
 * handles — a photograph of somebody's face and of their university ID. The DPDP
 * Act 2023's minimisation principle is implemented as an absence: there is no
 * `fullName` on a capture, no device fingerprint, no geolocation, no EXIF, and
 * no derived measurement of any sort. What we hold is an image, when it was
 * taken, which attempt it belongs to, and who (if anyone) has looked at it.
 */

/** The private bucket. Separate from `question-media` on purpose — see 0012 §4. */
export const PROCTOR_BUCKET = 'proctor-captures';

/**
 * Images only, and the same four raster formats Pass 7 settled on.
 *
 * No PDF, even for the ID card: §15.1 says "a photo of their ID card", a
 * photograph is an image, and admitting a document format into a bucket of
 * candidate photographs widens the thing an invigilator's browser will be asked
 * to render for no gain. SVG is refused for Pass 7's reason — it is a document
 * that can carry script.
 */
export const PROCTOR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ProctorMimeType = (typeof PROCTOR_MIME_TYPES)[number];

/**
 * 4 MB. A webcam still is a few hundred kilobytes and a phone photograph of an
 * ID card is a couple of megabytes; anything larger is not a photograph of a
 * card, and the cap is also what makes the storage bound on a 600-seat exam
 * arithmetic rather than hope.
 */
export const MAX_PROCTOR_CAPTURE_BYTES = 4 * 1024 * 1024;

/** How long a signed capture URL is good for. Short: these are faces. */
export const PROCTOR_SIGNED_URL_TTL_SEC = 300;

export const ProctorCaptureKind = z.enum(['id_card', 'face', 'proctor_snapshot']);
export type ProctorCaptureKind = z.infer<typeof ProctorCaptureKind>;

/** The two kinds a candidate uploads at the identity step. */
export const IdentityCaptureKind = z.enum(['id_card', 'face']);
export type IdentityCaptureKind = z.infer<typeof IdentityCaptureKind>;

export const ConsentDecision = z.enum(['consented', 'declined']);
export type ConsentDecision = z.infer<typeof ConsentDecision>;

export const IdentityVerdict = z.enum(['pending', 'verified', 'rejected']);
export type IdentityVerdict = z.infer<typeof IdentityVerdict>;

/* ---------------------------------------------------------------------------
 * Inputs
 * ------------------------------------------------------------------------- */

/**
 * Body of POST /attempts/:id/identity/consent.
 *
 * The candidate's answer, and nothing else. There is deliberately no field for
 * WHAT they consented to: the consent copy is generated from the exam's own
 * frozen `proctoring` settings, so what was agreed to is reconstructible from
 * the version rather than from a string the browser sent back.
 */
export const IdentityConsentInput = z
  .object({
    decision: ConsentDecision,
    /** Pass 5's exam session, so a superseded tab cannot answer for a live one. */
    sessionId: z.string().trim().min(8).max(128).optional(),
  })
  .strict();
export type IdentityConsentInput = z.infer<typeof IdentityConsentInput>;

/** Multipart fields of POST /attempts/:id/identity/captures. */
export const UploadIdentityCaptureInput = z.object({
  kind: IdentityCaptureKind,
  sessionId: z.string().trim().min(8).max(128).optional(),
});
export type UploadIdentityCaptureInput = z.infer<typeof UploadIdentityCaptureInput>;

/**
 * Multipart fields of POST /attempts/:id/snapshots.
 *
 * `clientTs` is recorded and never trusted — exactly as `integrity_events`
 * records the device's clock. The SERVER's `now()` is what the interval is
 * applied against and what the timeline is ordered by.
 */
export const UploadSnapshotInput = z.object({
  sessionId: z.string().trim().min(8).max(128).optional(),
  clientTs: z.iso.datetime({ offset: true }).or(z.iso.datetime()).optional(),
});
export type UploadSnapshotInput = z.infer<typeof UploadSnapshotInput>;

/**
 * Body of POST /attempts/:id/identity/verify — the invigilator's judgement.
 *
 * A REJECTION requires a note. Pass 5 established that an intervention nobody
 * wrote a reason for is the one that cannot be explained to an appeal, and
 * refusing to let somebody start an exam is the most consequential thing on this
 * screen.
 */
export const VerifyIdentityInput = z
  .object({
    verdict: z.enum(['verified', 'rejected']),
    note: z.string().trim().max(1000).default(''),
  })
  .strict()
  .refine((value) => value.verdict !== 'rejected' || value.note.length > 0, {
    path: ['note'],
    message: 'A rejection must say why — the candidate and any appeal will need to read it.',
  });
export type VerifyIdentityInput = z.infer<typeof VerifyIdentityInput>;

/** Body of POST /attempts/:id/identity/bypass. */
export const BypassIdentityInput = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'Say why the check is being waived — this is recorded in the audit trail.')
      .max(1000),
  })
  .strict();
export type BypassIdentityInput = z.infer<typeof BypassIdentityInput>;

/** Body of POST /attempts/:id/captures/purge — an erasure, performed deliberately. */
export const PurgeCapturesInput = z
  .object({
    reason: z.string().trim().min(1, 'Say why these captures are being destroyed.').max(1000),
  })
  .strict();
export type PurgeCapturesInput = z.infer<typeof PurgeCapturesInput>;

/* ---------------------------------------------------------------------------
 * Views
 * ------------------------------------------------------------------------- */

/**
 * One capture, as a reviewer or the candidate themselves sees it.
 *
 * `id` addresses it; `url` is absent by design. The caller fetches
 * `/attempts/:id/captures/:captureId`, which re-authorises and redirects.
 */
export const ProctorCaptureView = z.object({
  id: Uuid,
  kind: ProctorCaptureKind,
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  /** Server time. The device's own clock, when sent, is in `clientTs`. */
  capturedAt: z.string(),
  clientTs: z.string().nullable(),
  /**
   * Integrity signals that stand near this still in the timeline, so a reviewer
   * can see a snapshot next to the tab-switch it coincided with.
   */
  flags: z.array(z.string()),
  /** When the retention policy destroys it. Shown to the candidate too. */
  expiresAt: z.string().nullable(),
});
export type ProctorCaptureView = z.infer<typeof ProctorCaptureView>;

/** The identity check for one attempt, as the invigilator's panel renders it. */
export const AttemptIdentityView = z.object({
  attemptId: Uuid,
  consent: ConsentDecision.nullable(),
  consentAt: z.string().nullable(),
  idCard: ProctorCaptureView.nullable(),
  face: ProctorCaptureView.nullable(),
  capturedAt: z.string().nullable(),
  verdict: IdentityVerdict,
  verifiedBy: Uuid.nullable(),
  verifiedAt: z.string().nullable(),
  verifyNote: z.string().nullable(),
  bypassedAt: z.string().nullable(),
  bypassReason: z.string().nullable(),
  /** Set once the retention sweeper or an erasure has destroyed the images. */
  purgedAt: z.string().nullable(),
});
export type AttemptIdentityView = z.infer<typeof AttemptIdentityView>;

/** The invigilator's whole view of one attempt's captures. */
export interface AttemptCapturesView {
  attemptId: string;
  identity: AttemptIdentityView | null;
  snapshots: ProctorCaptureView[];
  snapshotCount: number;
  /** The exam's policy, so the panel can say "snapshots are off for this exam". */
  proctoring: {
    active: boolean;
    identityCheck: boolean;
    liveSnapshots: boolean;
    snapshotIntervalSec: number | null;
    retentionDays: number;
  };
}

/**
 * The magic bytes of each accepted format.
 *
 * A separate, narrower sniffer from Pass 7's and Pass 8's rather than a reuse,
 * because the accepted SET is narrower: a GIF is a legitimate question figure
 * and is not a photograph of anybody, and this list is the one place that
 * difference is expressed. (Pass 7's rule stands either way — the mime is
 * decided by the BYTES, because `file.type` is whatever the client chose to send
 * and Storage serves an object back with the type we recorded.)
 */
export function sniffProctorMime(bytes: Uint8Array): ProctorMimeType | null {
  const at = (i: number) => bytes[i] ?? -1;

  // PNG
  if (
    at(0) === 0x89 &&
    at(1) === 0x50 &&
    at(2) === 0x4e &&
    at(3) === 0x47 &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG — what every webcam capture and phone photograph actually is.
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';

  // WEBP: "RIFF" .... "WEBP"
  if (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * The alt text stored against a capture.
 *
 * Pass 7 made `media_assets.alt_text` required by constraint, at four layers,
 * because a blind candidate sitting an unreadable paper is discovered on exam
 * day. A proctoring capture is the one case where the description cannot come
 * from an author — there is no author, and the only readers are the candidate
 * themselves and a reviewer — so the SERVER writes a true, fixed sentence per
 * kind rather than asking anyone to invent one.
 *
 * That is not a loophole in the alt-text rule: the rule is "every image has an
 * accurate description", and these descriptions are accurate. What it is not is
 * a description of the CONTENT, because describing the content would mean
 * looking at the face, which this pass does not do.
 */
export const PROCTOR_ALT_TEXT: Record<ProctorCaptureKind, string> = {
  id_card: 'Photograph of an identity document, submitted by the candidate before the exam',
  face: 'Photograph of the candidate, captured by webcam before the exam',
  proctor_snapshot: 'Webcam still captured during the exam at the invigilation interval',
};
