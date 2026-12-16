import { describe, expect, it } from 'vitest';
import {
  BypassIdentityInput,
  IdentityConsentInput,
  MAX_PROCTOR_CAPTURE_BYTES,
  PROCTOR_ALT_TEXT,
  PROCTOR_BUCKET,
  PROCTOR_MIME_TYPES,
  PurgeCapturesInput,
  sniffProctorMime,
  UploadIdentityCaptureInput,
  UploadSnapshotInput,
  VerifyIdentityInput,
} from '@/lib/contracts';
import { inspectCapture } from '@/lib/services/proctoring';
import { PROCTOR_CAPTURE_KINDS } from '@/lib/engine';

/**
 * The proctoring contracts (Pass 9 — docs/BUILD-SPEC.md §15.1).
 *
 * The two claims worth a mechanical test:
 *
 *   * **the mime comes from the BYTES.** Pass 7 established the rule and Pass 8
 *     extended it to candidate uploads; here it is a bucket of PHOTOGRAPHS OF
 *     PEOPLE, so a renamed executable arriving in it would be the worst version
 *     of that mistake.
 *   * **a rejection and a waiver cannot be recorded without a reason.** Refusing
 *     somebody their exam, or waiving the check that stood in their way, are the
 *     two acts an appeal would ask about.
 */

/** Real magic bytes, one format each. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0, 0, 0, 0, 0, 0, 0, 0]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0, 0, 0, 0, 0, 0, 0]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

describe('sniffProctorMime', () => {
  it.each([
    ['PNG', PNG, 'image/png'],
    ['JPEG', JPEG, 'image/jpeg'],
    ['WebP', WEBP, 'image/webp'],
  ])('recognises %s from its magic bytes', (_label, bytes, mime) => {
    expect(sniffProctorMime(bytes)).toBe(mime);
  });

  /**
   * A narrower set than Pass 7's, deliberately. A GIF is a legitimate question
   * figure and is not a photograph of anybody; an animated image is not a still,
   * and §15.1 is specific that this module stores stills.
   */
  it('refuses a GIF, which is legal for a question figure and is not a still', () => {
    expect(sniffProctorMime(GIF)).toBeNull();
  });

  it.each([
    ['a PDF', PDF],
    ['a ZIP container', ZIP],
    ['an SVG', SVG],
    ['an empty buffer', new Uint8Array()],
    ['a short buffer', new Uint8Array([0xff, 0xd8])],
  ])('refuses %s', (_label, bytes) => {
    expect(sniffProctorMime(bytes)).toBeNull();
  });

  it('agrees with the accepted list', () => {
    const recognised = [PNG, JPEG, WEBP].map((bytes) => sniffProctorMime(bytes));
    expect(new Set(recognised)).toEqual(new Set(PROCTOR_MIME_TYPES));
  });
});

describe('inspectCapture', () => {
  it('accepts a photograph and reports its content hash', () => {
    const result = inspectCapture({ name: 'face.jpg', type: 'image/jpeg', bytes: JPEG });
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.mime).toBe('image/jpeg');
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  /**
   * The claim is NOT what the client said; it is what the bytes are. Storage
   * serves an object back with the type we recorded, so recording the claim is
   * how a bucket of photographs becomes a bucket of anything.
   */
  it('refuses a PDF that claims to be a JPEG', () => {
    const result = inspectCapture({ name: 'card.jpg', type: 'image/jpeg', bytes: PDF });
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toMatch(/not a PNG, JPEG or WebP/i);
  });

  it('accepts a camera blob with no useful filename', () => {
    // What `canvas.toBlob` produces: no extension anybody chose, real bytes.
    const result = inspectCapture({ name: '', type: '', bytes: JPEG });
    expect('error' in result).toBe(false);
  });

  it('refuses an empty file', () => {
    const result = inspectCapture({ name: 'x.jpg', type: 'image/jpeg', bytes: new Uint8Array() });
    expect('error' in result).toBe(true);
  });

  it('refuses anything larger than the per-capture ceiling', () => {
    const oversized = new Uint8Array(MAX_PROCTOR_CAPTURE_BYTES + 1);
    oversized.set(JPEG.slice(0, 4));
    const result = inspectCapture({ name: 'big.jpg', type: 'image/jpeg', bytes: oversized });
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toMatch(/the limit is 4 MB/);
  });
});

describe('the inputs', () => {
  it('accepts a consent decision and rejects anything else', () => {
    expect(IdentityConsentInput.safeParse({ decision: 'consented' }).success).toBe(true);
    expect(IdentityConsentInput.safeParse({ decision: 'declined' }).success).toBe(true);
    expect(IdentityConsentInput.safeParse({ decision: 'maybe' }).success).toBe(false);
    // There is deliberately no field for WHAT was consented to: the copy is
    // generated from the exam's own frozen settings, so a client cannot claim it
    // agreed to something narrower than it was shown.
    expect(
      IdentityConsentInput.safeParse({ decision: 'consented', consentedTo: 'nothing' }).success,
    ).toBe(false);
  });

  it('accepts only the two identity kinds on the capture endpoint', () => {
    expect(UploadIdentityCaptureInput.safeParse({ kind: 'id_card' }).success).toBe(true);
    expect(UploadIdentityCaptureInput.safeParse({ kind: 'face' }).success).toBe(true);
    // A snapshot has its own endpoint; accepting it here would let a candidate
    // file a still as their identity photograph.
    expect(UploadIdentityCaptureInput.safeParse({ kind: 'proctor_snapshot' }).success).toBe(false);
  });

  it('records the device clock on a snapshot and never requires it', () => {
    expect(UploadSnapshotInput.safeParse({}).success).toBe(true);
    expect(
      UploadSnapshotInput.safeParse({ clientTs: '2026-12-16T09:00:00.000Z' }).success,
    ).toBe(true);
    expect(UploadSnapshotInput.safeParse({ clientTs: 'tuesday' }).success).toBe(false);
  });

  it('requires a reason for a rejection but not for a confirmation', () => {
    expect(VerifyIdentityInput.safeParse({ verdict: 'verified' }).success).toBe(true);
    expect(
      VerifyIdentityInput.safeParse({ verdict: 'verified', note: 'card matches' }).success,
    ).toBe(true);

    const bare = VerifyIdentityInput.safeParse({ verdict: 'rejected' });
    expect(bare.success).toBe(false);
    if (!bare.success) {
      expect(bare.error.issues[0]?.message).toMatch(/must say why/i);
    }

    expect(VerifyIdentityInput.safeParse({ verdict: 'rejected', note: '   ' }).success).toBe(false);
    expect(
      VerifyIdentityInput.safeParse({ verdict: 'rejected', note: 'card unreadable' }).success,
    ).toBe(true);
  });

  it('refuses a waiver or an erasure with no reason', () => {
    expect(BypassIdentityInput.safeParse({ reason: '' }).success).toBe(false);
    expect(BypassIdentityInput.safeParse({ reason: '   ' }).success).toBe(false);
    expect(BypassIdentityInput.safeParse({ reason: 'no webcam on machine 14' }).success).toBe(true);

    expect(PurgeCapturesInput.safeParse({ reason: '' }).success).toBe(false);
    expect(PurgeCapturesInput.safeParse({ reason: 'candidate requested erasure' }).success).toBe(
      true,
    );
  });
});

describe('the fixed descriptions', () => {
  /**
   * Pass 7 made alt text required at four layers because a blind candidate
   * sitting an unreadable paper is discovered on exam day. A capture is the one
   * case with no author to write one, so the SERVER supplies a true sentence per
   * kind — which describes what the photograph IS, never what is in it, because
   * describing the content would mean looking at the face.
   */
  it('has a non-empty description for every capture kind', () => {
    for (const kind of PROCTOR_CAPTURE_KINDS) {
      const alt = PROCTOR_ALT_TEXT[kind];
      expect(alt, `${kind} must have a description`).toBeTruthy();
      expect(alt.length).toBeGreaterThan(20);
      expect(alt.length).toBeLessThanOrEqual(500);
    }
  });

  it('names its own bucket, which is not the question-media one', () => {
    expect(PROCTOR_BUCKET).toBe('proctor-captures');
  });
});
