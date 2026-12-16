import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Media contracts (Pass 7 — images on questions).
 *
 * ## What is and is not accepted, and why
 *
 * Four raster formats. **SVG is deliberately absent**: it is a document, not a
 * picture — it can carry `<script>`, external references and CSS, and serving
 * one from a signed URL the browser treats as same-origin-ish is a stored-XSS
 * surface on a page where a candidate is authenticated and halfway through an
 * exam. Nothing in a question paper needs a vector, so the trade is free. The
 * same list is a CHECK constraint on `media_assets.mime`, because a rule only
 * enforced in TypeScript is a rule enforced until somebody writes a script.
 *
 * ## Alt text
 *
 * Required, everywhere, with no "decorative image" escape hatch. A decorative
 * image has no place on an exam paper: every picture on a question is either
 * load-bearing (and must be described) or should not be there.
 */

export const MEDIA_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type MediaMimeType = (typeof MEDIA_MIME_TYPES)[number];

/** 5 MB. A question figure that needs more than this needs cropping. */
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

/** How long a signed URL is good for. Long enough to render, short enough to be useless if shared. */
export const MEDIA_SIGNED_URL_TTL_SEC = 600;

export const MEDIA_BUCKET = 'question-media';

/** Multipart fields of POST /api/v1/media. The file itself rides alongside. */
export const UploadMediaInput = z.object({
  /**
   * The bank the image is being authored for. Not stored on the asset — assets
   * are per-ORG and shared across banks — but checked, so the authority to add
   * an image is the authority to author a question somewhere.
   */
  bankId: Uuid,
  altText: z
    .string()
    .trim()
    .min(1, 'alternative text is required — describe what the picture shows')
    .max(500),
});
export type UploadMediaInput = z.infer<typeof UploadMediaInput>;

/** What the authoring UI gets back. There is no storage key on this shape. */
export const MediaAssetView = z.object({
  id: Uuid,
  mime: z.enum(MEDIA_MIME_TYPES),
  bytes: z.number().int().nonnegative().nullable(),
  altText: z.string(),
  createdAt: z.string(),
  /** True when these exact bytes were already in the org's library. */
  deduplicated: z.boolean(),
});
export type MediaAssetView = z.infer<typeof MediaAssetView>;

/** Body of PATCH /api/v1/media/:assetId — correcting a description. */
export const UpdateMediaInput = z.object({
  altText: z.string().trim().min(1, 'alternative text is required').max(500),
});
export type UpdateMediaInput = z.infer<typeof UpdateMediaInput>;

/**
 * The magic bytes of each accepted format.
 *
 * Checked server-side against the actual bytes, because `file.type` is whatever
 * the browser felt like sending and a renamed `.exe` is still a renamed `.exe`.
 * Storage would serve it back with the content type we recorded, so recording
 * the client's claim is how a bucket of images becomes a bucket of anything.
 */
export function sniffImageMime(bytes: Uint8Array): MediaMimeType | null {
  const at = (i: number) => bytes[i] ?? -1;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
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

  // JPEG: FF D8 FF
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';

  // GIF: "GIF87a" / "GIF89a"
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

  return null;
}
