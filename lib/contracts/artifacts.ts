import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Candidate answer artifacts (Pass 8 — docs/BUILD-SPEC.md §15.2).
 *
 * The files a candidate's answer consists of: a photograph of their working, a
 * scanned sheet, a spreadsheet. They live in a PRIVATE Storage bucket with no
 * policy for any session, bound to one `attempt_item`, and are reachable only
 * through the attempt path (the candidate's own) or the grading path (a
 * marker's). Nothing in this file carries a storage key.
 *
 * ## Accepted formats
 *
 * Images reuse Pass 7's list, minus nothing and plus nothing — the reasoning
 * there (SVG is a document that can carry script) applies identically to a
 * candidate's upload, and a candidate's upload is far less trusted than an
 * examiner's. Documents are PDF and the Office formats a university actually
 * receives. Deliberately absent: archives (a zip is a container whose contents
 * nothing here inspects) and anything executable.
 */

export const ARTIFACT_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export const ARTIFACT_DOCUMENT_MIMES = [
  'application/pdf',
  'text/plain',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

export const ARTIFACT_MIMES = [...ARTIFACT_IMAGE_MIMES, ...ARTIFACT_DOCUMENT_MIMES] as const;
export type ArtifactMime = (typeof ARTIFACT_MIMES)[number];

export const ARTIFACT_BUCKET = 'answer-artifacts';

/** 25 MB. A scanned answer booklet fits; a video does not, and should not. */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;

/** How long a signed URL for an artifact is good for. */
export const ARTIFACT_SIGNED_URL_TTL_SEC = 600;

export const ArtifactKind = z.enum(['image', 'document']);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

/**
 * How the candidate produced the file (§15.2 asks for each capture to be logged).
 *
 *   file    chosen from the device
 *   camera  captured in the browser with getUserMedia
 *   phone   captured on a phone through the QR hand-off
 */
export const CaptureMethod = z.enum(['file', 'camera', 'phone']);
export type CaptureMethod = z.infer<typeof CaptureMethod>;

export const ArtifactScanStatus = z.enum(['pending', 'clean', 'infected', 'error', 'skipped']);
export type ArtifactScanStatus = z.infer<typeof ArtifactScanStatus>;

/** Multipart fields of POST /attempts/:id/items/:itemId/artifacts. */
export const UploadArtifactInput = z.object({
  captureMethod: CaptureMethod.default('file'),
  /** Pass 5's exam session, so a superseded tab cannot keep uploading. */
  sessionId: z.string().trim().min(8).max(128).optional(),
});
export type UploadArtifactInput = z.infer<typeof UploadArtifactInput>;

/** What the candidate's runner is told about one of their own files. */
export const ArtifactView = z.object({
  id: Uuid,
  attemptItemId: Uuid,
  kind: ArtifactKind,
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  captureMethod: CaptureMethod,
  scanStatus: ArtifactScanStatus,
  /** The reviewer-facing reason an upload was quarantined. */
  scanDetail: z.string().nullable(),
  fileName: z.string(),
  createdAt: z.string(),
});
export type ArtifactView = z.infer<typeof ArtifactView>;

/* ---------------------------------------------------------------------------
 * The QR hand-off (§15.2 capture method 3)
 * ------------------------------------------------------------------------- */

/** Ten minutes: long enough to find a phone, short enough to be useless later. */
export const CAPTURE_TOKEN_TTL_SEC = 600;

/**
 * A capture token, as it appears in a URL.
 *
 * 32 random bytes, base64url. Stored only as a sha256 digest, so a leak of the
 * table is not a leak of the tokens — the same reasoning as a password hash, and
 * for the same reason: this string IS the credential.
 */
export const CaptureToken = z
  .string()
  .trim()
  .length(43)
  .regex(/^[A-Za-z0-9_-]+$/, 'not a capture token');
export type CaptureToken = z.infer<typeof CaptureToken>;

/** Body of POST /attempts/:id/items/:itemId/capture-token. */
export const IssueCaptureTokenInput = z
  .object({ sessionId: z.string().trim().min(8).max(128).optional() })
  .strict();
export type IssueCaptureTokenInput = z.infer<typeof IssueCaptureTokenInput>;

export const CaptureTokenView = z.object({
  /** The absolute URL the QR encodes. */
  url: z.string().url(),
  /** The same thing as a short code, for a phone that cannot scan. */
  token: CaptureToken,
  expiresAt: z.string(),
  /** Uploads this token may still perform. */
  remainingUses: z.number().int().nonnegative(),
});
export type CaptureTokenView = z.infer<typeof CaptureTokenView>;

/**
 * What the mobile capture page is allowed to know.
 *
 * Deliberately almost nothing: enough to show the candidate they are on the
 * right question, and not one field more. No candidate name, no exam title, no
 * attempt id, no other item on the paper. A token that leaked would reveal a
 * question number and a count of photographs.
 */
export const CaptureSessionView = z.object({
  questionPosition: z.number().int(),
  questionType: z.enum(['photo_upload', 'file_upload']),
  /** How many images are already attached to this item. */
  attached: z.number().int().nonnegative(),
  maxImages: z.number().int().positive(),
  expiresAt: z.string(),
  remainingUses: z.number().int().nonnegative(),
});
export type CaptureSessionView = z.infer<typeof CaptureSessionView>;

/**
 * The magic bytes of each accepted format, checked against the actual content.
 *
 * `file.type` is whatever the client sent, and Storage serves an object back with
 * the type we recorded — so recording the claim is how a bucket of answers
 * becomes a bucket of anything. Pass 7 established this for examiner uploads; a
 * candidate's upload is the case it was really written for.
 */
export function sniffArtifactMime(bytes: Uint8Array): ArtifactMime | null {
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

  // JPEG
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';

  // GIF
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif';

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

  // PDF: "%PDF-"
  if (
    at(0) === 0x25 &&
    at(1) === 0x50 &&
    at(2) === 0x44 &&
    at(3) === 0x46 &&
    at(4) === 0x2d
  ) {
    return 'application/pdf';
  }

  // DOCX / XLSX are ZIP containers: "PK\x03\x04". Which one is decided by the
  // declared type, because telling them apart means reading the archive's
  // directory — and `inspectArtifact` refuses an undeclared ZIP outright.
  if (at(0) === 0x50 && at(1) === 0x4b && at(2) === 0x03 && at(3) === 0x04) return null;

  return null;
}

export function kindForMime(mime: string): ArtifactKind {
  return (ARTIFACT_IMAGE_MIMES as readonly string[]).includes(mime) ? 'image' : 'document';
}
