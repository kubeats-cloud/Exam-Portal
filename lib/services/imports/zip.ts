import 'server-only';

import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * A minimal, limits-first ZIP reader and writer (Pass 13).
 *
 * ## Why this is not a dependency
 *
 * A QTI content package is a zip, and a zip from a stranger is three attacks
 * before it is a file:
 *
 *   * **Zip bombs.** 42.zip is 42 kB and expands to 4.5 PB. A reader that
 *     inflates first and asks questions afterwards is a memory exhaustion away
 *     from taking the worker — and with it exam day — down.
 *   * **Zip slip (CWE-22).** An entry named `../../etc/cron.d/evil` escapes the
 *     extraction directory. We never write to disk, so the vector is not
 *     reachable here; the paths are refused anyway, because "we do not currently
 *     write these to disk" is a property of today's code and the refusal is a
 *     property of the format.
 *   * **Structure confusion.** Overlapping entries, lying central-directory
 *     sizes, and local headers that disagree with the directory.
 *
 * The defence against all three is the same: read the CENTRAL DIRECTORY, decide
 * from the declared sizes BEFORE inflating anything, and give `inflateRaw` a
 * hard output ceiling so a lying header cannot expand past it either. That is
 * perhaps eighty lines of logic, and writing them here means the limits are the
 * first thing in the file rather than an option somebody has to remember to
 * pass. Pass 6 made the same call about a PDF library (take the smallest thing
 * that does the job); here the smallest thing is `node:zlib`, which is already
 * in the runtime.
 *
 * It implements the subset a content package uses: stored and deflated entries,
 * no encryption, no zip64, no multi-disk. Anything else is REFUSED with a
 * sentence rather than half-read.
 */

export interface ZipLimits {
  /** Entries in one archive. */
  maxEntries: number;
  /** Uncompressed bytes for any single entry. */
  maxEntryBytes: number;
  /** Uncompressed bytes for the whole archive. */
  maxTotalBytes: number;
  /**
   * Largest tolerated expansion factor for one entry.
   *
   * XML compresses extremely well — 100:1 is ordinary for a question paper — so
   * the ratio is deliberately generous. It is a backstop behind the absolute
   * byte ceilings above, not the primary defence: the ceilings are.
   */
  maxRatio: number;
  /** Characters in an entry path. */
  maxPathLength: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2_000,
  maxEntryBytes: 4 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxRatio: 500,
  maxPathLength: 240,
};

export interface ZipEntry {
  path: string;
  bytes: Uint8Array;
}

export type ZipReadResult =
  | { ok: true; entries: ZipEntry[] }
  | { ok: false; reason: string; hostile: boolean };

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const ZIP64_SENTINEL = 0xffffffff;

/** `PK\x03\x04` — the only thing that makes a file a zip. */
export function sniffZip(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

/**
 * Whether a path inside an archive is safe to USE.
 *
 * Nothing here is written to the filesystem, so this is defence in depth rather
 * than the only thing standing between an upload and `/etc`. It is applied
 * anyway: a path that tries to escape tells you something about the archive,
 * and the right response to "this file is trying something" is to stop.
 */
export function isSafeZipPath(path: string, maxLength: number): boolean {
  if (path === '' || path.length > maxLength) return false;
  // A backslash is a legal character in a zip name and a separator on Windows.
  if (path.includes('\\')) return false;
  if (path.startsWith('/')) return false;
  // A drive letter, and the UNC form.
  if (/^[A-Za-z]:/.test(path)) return false;
  if (path.split('/').some((segment) => segment === '..')) return false;
  // Control characters have no business in a package's file names.
  for (const character of path) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/**
 * Reads an archive into its entries, refusing before it inflates.
 *
 * Directory entries are skipped rather than returned: they carry no bytes and a
 * caller that iterates "files" should not have to know the difference.
 */
export function readZip(bytes: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipReadResult {
  if (bytes.byteLength < 22) {
    return { ok: false, reason: 'this file is too small to be a zip archive', hostile: false };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // The end-of-central-directory record is the last thing in the file, possibly
  // followed by a comment, so it is found by scanning backwards.
  let eocd = -1;
  const scanFloor = Math.max(0, bytes.byteLength - 22 - 65_535);
  for (let at = bytes.byteLength - 22; at >= scanFloor; at -= 1) {
    if (u32(view, at) === SIG_EOCD) {
      eocd = at;
      break;
    }
  }

  if (eocd === -1) {
    return {
      ok: false,
      reason: 'this file is not a zip archive (no end-of-central-directory record)',
      hostile: false,
    };
  }

  const entryCount = u16(view, eocd + 10);
  const directorySize = u32(view, eocd + 12);
  const directoryOffset = u32(view, eocd + 16);

  if (u16(view, eocd + 4) !== 0 || u16(view, eocd + 6) !== 0) {
    return { ok: false, reason: 'multi-disk zip archives are not supported', hostile: false };
  }

  if (entryCount === 0xffff || directoryOffset === ZIP64_SENTINEL || directorySize === ZIP64_SENTINEL) {
    return {
      ok: false,
      reason: 'this archive is in zip64 format, which this importer does not read',
      hostile: false,
    };
  }

  if (entryCount > limits.maxEntries) {
    return {
      ok: false,
      reason: `this archive holds ${entryCount} files; the limit is ${limits.maxEntries}`,
      hostile: true,
    };
  }

  if (directoryOffset + directorySize > bytes.byteLength) {
    return { ok: false, reason: 'this archive is truncated or malformed', hostile: false };
  }

  const entries: ZipEntry[] = [];
  let at = directoryOffset;
  let totalBytes = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (at + 46 > bytes.byteLength || u32(view, at) !== SIG_CENTRAL) {
      return { ok: false, reason: 'this archive is truncated or malformed', hostile: false };
    }

    const flags = u16(view, at + 8);
    const method = u16(view, at + 10);
    const compressedSize = u32(view, at + 20);
    const uncompressedSize = u32(view, at + 24);
    const nameLength = u16(view, at + 28);
    const extraLength = u16(view, at + 30);
    const commentLength = u16(view, at + 32);
    const localOffset = u32(view, at + 42);

    const path = new TextDecoder('utf-8', { fatal: false }).decode(
      bytes.subarray(at + 46, at + 46 + nameLength),
    );

    at += 46 + nameLength + extraLength + commentLength;

    // Bit 0 is the encryption flag. An encrypted package cannot be reviewed, and
    // trying passwords is not something an importer does.
    if ((flags & 0x1) !== 0) {
      return {
        ok: false,
        reason: `"${path}" is encrypted; upload an unprotected package`,
        hostile: false,
      };
    }

    if (path.endsWith('/') || uncompressedSize === 0) {
      // A directory, or an empty file. Neither carries anything to parse.
      continue;
    }

    if (!isSafeZipPath(path, limits.maxPathLength)) {
      return {
        ok: false,
        reason:
          `this archive contains a file path that tries to escape it ("${path.slice(0, 80)}"). ` +
          'A package whose entries point outside themselves is refused whole.',
        hostile: true,
      };
    }

    if (uncompressedSize > limits.maxEntryBytes) {
      return {
        ok: false,
        reason: `"${path}" expands to ${uncompressedSize} bytes; the per-file limit is ${limits.maxEntryBytes}`,
        hostile: true,
      };
    }

    totalBytes += uncompressedSize;
    if (totalBytes > limits.maxTotalBytes) {
      return {
        ok: false,
        reason: `this archive expands to more than ${limits.maxTotalBytes} bytes`,
        hostile: true,
      };
    }

    if (compressedSize > 0 && uncompressedSize / compressedSize > limits.maxRatio) {
      return {
        ok: false,
        reason:
          `"${path}" compresses ${Math.round(uncompressedSize / compressedSize)}:1, which is ` +
          'characteristic of a decompression bomb rather than a question paper',
        hostile: true,
      };
    }

    if (method !== 0 && method !== 8) {
      return {
        ok: false,
        reason: `"${path}" uses compression method ${method}; only stored and deflate are read`,
        hostile: false,
      };
    }

    // --- the local header, which is where the data actually is ----------------
    if (localOffset + 30 > bytes.byteLength || u32(view, localOffset) !== SIG_LOCAL) {
      return { ok: false, reason: `"${path}" has no local file header`, hostile: false };
    }

    const localNameLength = u16(view, localOffset + 26);
    const localExtraLength = u16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > bytes.byteLength) {
      return { ok: false, reason: `"${path}" extends past the end of the archive`, hostile: false };
    }

    const raw = bytes.subarray(dataStart, dataEnd);

    let content: Uint8Array;
    if (method === 0) {
      content = raw;
    } else {
      try {
        /**
         * `maxOutputLength` is the real defence, not the ratio check above.
         *
         * The declared `uncompressedSize` is attacker-controlled: an archive can
         * claim 1 kB and deliver gigabytes. zlib stops at the ceiling and
         * throws, so the lie costs the limit rather than the host.
         */
        content = new Uint8Array(
          inflateRawSync(raw, { maxOutputLength: limits.maxEntryBytes }),
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (/maxOutputLength|buffer size/i.test(message)) {
          return {
            ok: false,
            reason:
              `"${path}" expands past the ${limits.maxEntryBytes}-byte limit even though its ` +
              'header claims otherwise — this archive is a decompression bomb',
            hostile: true,
          };
        }
        return { ok: false, reason: `"${path}" could not be decompressed`, hostile: false };
      }
    }

    entries.push({ path, bytes: content });
  }

  if (entries.length === 0) {
    return { ok: false, reason: 'this archive contains no files', hostile: false };
  }

  return { ok: true, entries };
}

/* ---------------------------------------------------------------------------
 * Writing
 * ------------------------------------------------------------------------- */

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }

  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipFileInput {
  path: string;
  content: string | Uint8Array;
}

/**
 * Writes an archive.
 *
 * Deterministic: every entry carries the same fixed DOS timestamp (1980-01-01,
 * the earliest the format can express), so exporting the same questions twice
 * produces byte-identical files. That is worth more than a modification time
 * nobody reads — a diffable export is a checkable export, and a test can assert
 * on the bytes.
 */
export function writeZip(files: readonly ZipFileInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.path);
    const content =
      typeof file.content === 'string' ? encoder.encode(file.content) : file.content;
    const deflated = new Uint8Array(deflateRawSync(content, { level: 9 }));
    // A tiny file can deflate LARGER than it started; store it instead.
    const stored = deflated.byteLength >= content.byteLength;
    const payload = stored ? content : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(content);

    const local = new Uint8Array(30 + nameBytes.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, SIG_LOCAL, true);
    localView.setUint16(4, 20, true); // version needed
    localView.setUint16(6, 0, true); // flags
    localView.setUint16(8, method, true);
    localView.setUint16(10, 0, true); // time
    localView.setUint16(12, 0x0021, true); // date: 1980-01-01
    localView.setUint32(14, crc, true);
    localView.setUint32(18, payload.byteLength, true);
    localView.setUint32(22, content.byteLength, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, 0, true); // extra
    local.set(nameBytes, 30);

    locals.push(local, payload);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, SIG_CENTRAL, true);
    centralView.setUint16(4, 20, true); // version made by
    centralView.setUint16(6, 20, true); // version needed
    centralView.setUint16(8, 0, true); // flags
    centralView.setUint16(10, method, true);
    centralView.setUint16(12, 0, true); // time
    centralView.setUint16(14, 0x0021, true); // date
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, payload.byteLength, true);
    centralView.setUint32(24, content.byteLength, true);
    centralView.setUint16(28, nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true); // extra
    centralView.setUint16(32, 0, true); // comment
    centralView.setUint16(34, 0, true); // disk
    centralView.setUint16(36, 0, true); // internal attrs
    centralView.setUint32(38, 0, true); // external attrs
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    centrals.push(central);
    offset += local.byteLength + payload.byteLength;
  }

  const directorySize = centrals.reduce((sum, entry) => sum + entry.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, SIG_EOCD, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, directorySize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  const parts = [...locals, ...centrals, eocd];
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);

  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }

  return out;
}
