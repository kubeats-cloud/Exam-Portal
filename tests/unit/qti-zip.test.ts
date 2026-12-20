import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZIP_LIMITS,
  isSafeZipPath,
  readZip,
  sniffZip,
  writeZip,
} from '@/lib/services/imports/zip';

/**
 * The zip reader's refusals (Pass 13).
 *
 * Every hostile case here is built by hand rather than committed as a binary
 * fixture: a decompression bomb in the repository is a decompression bomb in
 * everybody's checkout, and a reader of this file can see exactly what the
 * attack is instead of taking a .zip on trust.
 */

const text = (entry: { bytes: Uint8Array } | undefined): string =>
  entry === undefined ? '' : new TextDecoder().decode(entry.bytes);

describe('writeZip / readZip', () => {
  it('round-trips a package', () => {
    const bytes = writeZip([
      { path: 'imsmanifest.xml', content: '<manifest/>' },
      { path: 'items/one.xml', content: '<assessmentItem identifier="A"/>' },
      { path: 'README.txt', content: 'hello' },
    ]);

    expect(sniffZip(bytes)).toBe(true);

    const result = readZip(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.entries.map((entry) => entry.path)).toEqual([
      'imsmanifest.xml',
      'items/one.xml',
      'README.txt',
    ]);
    expect(text(result.entries[1])).toBe('<assessmentItem identifier="A"/>');
  });

  it('is deterministic, so the same questions export to the same bytes', () => {
    const files = [{ path: 'a.xml', content: '<a/>' }];
    expect(Buffer.from(writeZip(files)).equals(Buffer.from(writeZip(files)))).toBe(true);
  });

  it('handles content that compresses badly by storing it', () => {
    const incompressible = new Uint8Array(64);
    for (let i = 0; i < incompressible.length; i += 1) incompressible[i] = (i * 37) % 251;

    const result = readZip(writeZip([{ path: 'x.bin', content: incompressible }]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Buffer.from(result.entries[0]?.bytes ?? new Uint8Array()).equals(Buffer.from(incompressible))).toBe(
      true,
    );
  });
});

describe('readZip — hostile archives', () => {
  it('refuses an entry that declares more than the per-file limit', () => {
    // A megabyte of zeros compresses to about a kilobyte; ten of them exceed the
    // per-entry ceiling and are refused from the DECLARED size, before any
    // inflation happens at all.
    const bomb = writeZip([
      { path: 'bomb.xml', content: new Uint8Array(DEFAULT_ZIP_LIMITS.maxEntryBytes + 1024) },
    ]);

    expect(bomb.byteLength).toBeLessThan(100_000); // it really is a bomb

    const result = readZip(bomb);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/per-file limit/);
    expect(result.hostile).toBe(true);
  });

  it('refuses an entry whose header LIES about how big it is', () => {
    const payload = new Uint8Array(2 * 1024 * 1024);
    const bytes = writeZip([{ path: 'liar.xml', content: payload }]);

    // Rewrite both copies of the uncompressed size — local header and central
    // directory — to claim 100 bytes. Only the inflate ceiling can catch this.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(22, 100, true);
    const central = bytes.indexOf(0x50, 100);
    for (let at = 0; at + 4 <= bytes.byteLength; at += 1) {
      if (view.getUint32(at, true) === 0x02014b50) {
        view.setUint32(at + 24, 100, true);
        break;
      }
    }
    expect(central).toBeGreaterThan(0);

    const result = readZip(bytes, { ...DEFAULT_ZIP_LIMITS, maxEntryBytes: 64 * 1024 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/decompression bomb|could not be decompressed/);
  });

  it('refuses an archive with more entries than the limit', () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      path: `items/${index}.xml`,
      content: '<a/>',
    }));
    const result = readZip(writeZip(many), { ...DEFAULT_ZIP_LIMITS, maxEntries: 10 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/the limit is 10/);
    expect(result.hostile).toBe(true);
  });

  it('refuses an archive whose total expansion exceeds the budget', () => {
    // Content that does NOT compress, so the ratio backstop stays out of the
    // way and the TOTAL budget is what refuses the archive.
    const noise = new Uint8Array(200_000);
    for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) % 256;
    const files = Array.from({ length: 8 }, (_, index) => ({
      path: `items/${index}.xml`,
      content: noise,
    }));
    const result = readZip(writeZip(files), {
      ...DEFAULT_ZIP_LIMITS,
      maxEntryBytes: 1024 * 1024,
      maxTotalBytes: 500_000,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/expands to more than/);
  });

  it.each([
    ['a traversal path', '../../etc/passwd'],
    ['an absolute path', '/etc/passwd'],
    ['a Windows drive', 'C:/windows/system32/evil.xml'],
    ['a backslash separator', 'items\\..\\..\\evil.xml'],
  ])('refuses %s (zip slip)', (_label, path) => {
    const result = readZip(writeZip([{ path, content: '<a/>' }]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/escape/);
    expect(result.hostile).toBe(true);
  });

  it('refuses a file that is not a zip at all', () => {
    const result = readZip(new TextEncoder().encode('%PDF-1.7 this is a pdf'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.hostile).toBe(false);
  });

  it('accepts an ordinary nested path', () => {
    expect(isSafeZipPath('items/one.xml', 240)).toBe(true);
    expect(isSafeZipPath('a/b/c/d.xml', 240)).toBe(true);
    expect(isSafeZipPath('..', 240)).toBe(false);
    expect(isSafeZipPath('a/../b', 240)).toBe(false);
    expect(isSafeZipPath('x'.repeat(300), 240)).toBe(false);
  });
});
