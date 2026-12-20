import { deflateRawSync } from 'node:zlib';

/**
 * A minimal ZIP writer for FIXTURES, deliberately independent of the one under
 * test (Pass 13).
 *
 * Two reasons it is not `lib/services/imports/zip.ts`:
 *
 *   1. **Independence.** Building an attack with the same writer the reader
 *      trusts is a weaker test than building it separately. A fixture is an
 *      INPUT; it should be made the way a third-party tool would make it, not
 *      the way our reader would like it.
 *   2. **`server-only`.** The service module carries the `server-only` guard,
 *      which throws in any process that does not resolve the `react-server`
 *      condition — including the Playwright runner. A fixture imported by an
 *      E2E spec cannot reach through it.
 *
 * It writes the same subset the reader understands: stored or deflated entries,
 * no encryption, no zip64. The service's own writer is exercised directly by
 * `tests/unit/qti-zip.test.ts`.
 */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

let table: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (table === null) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (table[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface FixtureZipEntry {
  path: string;
  content: string | Uint8Array;
  /** Force STORED, as many real-world packagers do for small files. */
  stored?: boolean;
}

export function buildFixtureZip(entries: readonly FixtureZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const content =
      typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const deflated = entry.stored === true ? content : new Uint8Array(deflateRawSync(content));
    const useStore = entry.stored === true || deflated.byteLength >= content.byteLength;
    const payload = useStore ? content : deflated;
    const method = useStore ? 0 : 8;
    const crc = crc32(content);

    const local = new Uint8Array(30 + name.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, SIG_LOCAL, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, method, true);
    localView.setUint16(12, 0x0021, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, payload.byteLength, true);
    localView.setUint32(22, content.byteLength, true);
    localView.setUint16(26, name.byteLength, true);
    local.set(name, 30);

    parts.push(local, payload);

    const directory = new Uint8Array(46 + name.byteLength);
    const directoryView = new DataView(directory.buffer);
    directoryView.setUint32(0, SIG_CENTRAL, true);
    directoryView.setUint16(4, 20, true);
    directoryView.setUint16(6, 20, true);
    directoryView.setUint16(10, method, true);
    directoryView.setUint16(14, 0x0021, true);
    directoryView.setUint32(16, crc, true);
    directoryView.setUint32(20, payload.byteLength, true);
    directoryView.setUint32(24, content.byteLength, true);
    directoryView.setUint16(28, name.byteLength, true);
    directoryView.setUint32(42, offset, true);
    directory.set(name, 46);

    central.push(directory);
    offset += local.byteLength + payload.byteLength;
  }

  const directorySize = central.reduce((sum, entry) => sum + entry.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, SIG_EOCD, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, directorySize, true);
  eocdView.setUint32(16, offset, true);

  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.byteLength, 0));
  let cursor = 0;
  for (const part of all) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}
