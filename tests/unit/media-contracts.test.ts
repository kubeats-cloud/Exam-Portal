import { describe, expect, it } from 'vitest';
import {
  MAX_MEDIA_BYTES,
  MEDIA_MIME_TYPES,
  MediaRef,
  QuestionMedia,
  sniffImageMime,
  UploadMediaInput,
} from '@/lib/contracts';
import { validateMediaUpload } from '@/lib/services/media';
import { validateMediaRef, validateQuestionMedia } from '@/lib/engine';

/**
 * The image rules, at the two layers below the database.
 *
 * Two claims are under test and both are load-bearing on exam day:
 *
 *   1. **The mime type is decided by the BYTES.** `file.type` is whatever the
 *      browser chose to send, and Storage serves an object back with the type we
 *      recorded — so recording the client's claim is how a bucket of images
 *      becomes a bucket of arbitrary content served to an authenticated
 *      candidate. SVG is refused outright: it can carry script.
 *   2. **Alt text cannot be omitted.** Four layers enforce it (this schema, the
 *      engine, the upload endpoint, a CHECK constraint); two of them are here.
 */

/** Minimal byte prefixes — a sniffer reads the magic number, not the file. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
const HTML = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0, 0, 0, 0]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);

describe('sniffImageMime', () => {
  it.each([
    ['PNG', PNG, 'image/png'],
    ['JPEG', JPEG, 'image/jpeg'],
    ['GIF', GIF, 'image/gif'],
    ['WebP', WEBP, 'image/webp'],
  ])('recognises %s from its magic bytes', (_label, bytes, expected) => {
    expect(sniffImageMime(bytes)).toBe(expected);
  });

  it.each([
    ['an SVG', SVG],
    ['an HTML document', HTML],
    ['a PDF', PDF],
    ['a ZIP', ZIP],
    ['nothing at all', new Uint8Array()],
    ['a truncated PNG header', new Uint8Array([0x89, 0x50])],
    ['a RIFF container that is not WebP', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20])],
  ])('refuses %s', (_label, bytes) => {
    expect(sniffImageMime(bytes)).toBeNull();
  });

  it('never returns a type outside the accepted list', () => {
    for (const bytes of [PNG, JPEG, GIF, WEBP]) {
      const mime = sniffImageMime(bytes);
      expect(MEDIA_MIME_TYPES).toContain(mime);
    }
  });
});

describe('validateMediaUpload', () => {
  const upload = (bytes: Uint8Array, type = 'image/png') => ({
    name: 'figure.png',
    type,
    bytes,
  });

  it('accepts a PNG and hashes it', () => {
    const result = validateMediaUpload(upload(PNG));
    expect(result).toMatchObject({ mime: 'image/png' });
    if ('error' in result) throw new Error('expected ok');
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('is content-addressed: the same bytes hash the same', () => {
    const a = validateMediaUpload(upload(PNG));
    const b = validateMediaUpload(upload(new Uint8Array(PNG)));
    if ('error' in a || 'error' in b) throw new Error('expected ok');
    expect(a.sha256).toBe(b.sha256);
  });

  it('IGNORES the content type the client claimed', () => {
    // An SVG announcing itself as a PNG is still refused…
    expect(validateMediaUpload(upload(SVG, 'image/png'))).toMatchObject({
      error: expect.stringContaining('not a PNG'),
    });
    // …and a PNG announcing itself as an executable is still accepted.
    expect(validateMediaUpload(upload(PNG, 'application/x-msdownload'))).toMatchObject({
      mime: 'image/png',
    });
  });

  it('refuses an empty upload', () => {
    expect(validateMediaUpload(upload(new Uint8Array()))).toMatchObject({
      error: expect.stringContaining('empty'),
    });
  });

  it('refuses an oversized upload', () => {
    const big = new Uint8Array(MAX_MEDIA_BYTES + 1);
    big.set(PNG);
    expect(validateMediaUpload(upload(big))).toMatchObject({
      error: expect.stringContaining('limit'),
    });
  });

  it('says why an SVG is refused, rather than only that it is', () => {
    const result = validateMediaUpload(upload(SVG, 'image/svg+xml'));
    if (!('error' in result)) throw new Error('expected an error');
    expect(result.error).toContain('scripts');
  });
});

describe('UploadMediaInput', () => {
  const valid = { bankId: '11111111-2222-4333-8444-555555555555', altText: 'A circuit diagram.' };

  it('accepts a described upload', () => {
    expect(UploadMediaInput.safeParse(valid).success).toBe(true);
  });

  it.each([
    ['no alt text at all', { ...valid, altText: undefined }],
    ['an empty alt text', { ...valid, altText: '' }],
    ['whitespace as alt text', { ...valid, altText: '   ' }],
    ['a bankId that is not a uuid', { ...valid, bankId: 'bank-1' }],
  ])('refuses %s', (_label, input) => {
    expect(UploadMediaInput.safeParse(input).success).toBe(false);
  });

  it('explains what alternative text is for, in the error', () => {
    const result = UploadMediaInput.safeParse({ ...valid, altText: '' });
    if (result.success) throw new Error('expected a failure');
    expect(result.error.issues.map((i) => i.message).join(' ')).toContain('required');
  });
});

describe('the MediaRef contract and the engine agree', () => {
  const ref = { assetId: '11111111-2222-4333-8444-555555555555', alt: 'A circuit diagram.' };

  it('both accept a described reference', () => {
    expect(MediaRef.safeParse(ref).success).toBe(true);
    expect(validateMediaRef(ref, 'payload.media.stem').ok).toBe(true);
  });

  it.each([
    ['a missing description', { ...ref, alt: undefined }],
    ['an empty description', { ...ref, alt: '' }],
    ['a whitespace description', { ...ref, alt: '\t ' }],
    ['a missing asset id', { ...ref, assetId: undefined }],
    ['an asset id that is not a uuid', { ...ref, assetId: 'asset-1' }],
  ])('both refuse %s', (_label, input) => {
    expect(MediaRef.safeParse(input).success).toBe(false);
    expect(validateMediaRef(input, 'payload.media.stem').ok).toBe(false);
  });

  it('both refuse a description longer than the column allows', () => {
    const long = { ...ref, alt: 'x'.repeat(501) };
    expect(MediaRef.safeParse(long).success).toBe(false);
    expect(validateMediaRef(long, 'payload.media.stem').ok).toBe(false);
  });

  it('both accept a media block pinned to a known option', () => {
    const media = { media: { parts: { A: ref } } };
    expect(QuestionMedia.safeParse(media.media).success).toBe(true);
    expect(validateQuestionMedia(media, ['A', 'B']).ok).toBe(true);
  });

  it('the engine refuses a part the question does not contain', () => {
    // Zod cannot know which ids exist, so this one is the engine's alone — and
    // it is the layer that catches an image nobody will ever see.
    const media = { media: { parts: { Z: ref } } };
    expect(QuestionMedia.safeParse(media.media).success).toBe(true);
    const result = validateQuestionMedia(media, ['A', 'B']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('payload.media.parts.Z');
  });

  it('treats an absent media block as no images rather than an error', () => {
    const result = validateQuestionMedia({}, ['A']);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBeUndefined();
  });
});
