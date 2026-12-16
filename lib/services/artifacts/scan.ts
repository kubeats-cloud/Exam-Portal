import 'server-only';

import { sniffArtifactMime } from '@/lib/contracts';

/**
 * The answer-artifact scan (§15.2 asks for "size/type checks + virus scan").
 *
 * ## What this is, stated plainly
 *
 * **This is not antivirus.** It is a content inspection that refuses the things
 * an actual exam actually receives by accident or by mischief, behind a provider
 * interface so that real AV can be dropped in without touching a call site —
 * exactly the shape Pass 4 gave the email provider (catcher · Resend · SES).
 *
 * Writing a signature-matching engine would be worse than useless: it would look
 * like antivirus to whoever read the deployment checklist, while detecting
 * nothing anybody has written since 2003. So the local provider does the checks
 * that are genuinely worth doing on an exam answer, says what they are, and the
 * `clamav` provider — the one a deployment should actually enable — is a thin
 * HTTP client to a real scanner.
 *
 * ## What the local provider checks
 *
 *   * the real content type, from magic bytes, against the accepted list;
 *   * executable and archive signatures, which are refused outright whatever the
 *     extension claims;
 *   * active content smuggled into an image container (`<script`, `<?php`,
 *     `<!ENTITY` in a JPEG comment or a PNG text chunk) — the one attack class a
 *     candidate upload plausibly carries, because the file is later served to a
 *     marker's browser;
 *   * the EICAR test string, so the pipeline can be exercised end to end.
 *
 * A verdict of `clean` from this provider means "nothing here is obviously
 * dangerous", not "scanned". The distinction is recorded in `scan_detail`, which
 * names the provider, so an auditor reading a quarantined row can tell which
 * engine formed the opinion.
 */

export type ScanVerdict = 'clean' | 'infected' | 'error' | 'skipped';

export interface ScanResult {
  status: ScanVerdict;
  /** Shown to a reviewer, and stored. Names the provider that decided. */
  detail: string;
}

export interface ScanProvider {
  readonly name: string;
  scan(input: { bytes: Uint8Array; mime: string; fileName: string }): Promise<ScanResult>;
}

/** Signatures refused on sight, whatever the file is called. */
const DANGEROUS_SIGNATURES: ReadonlyArray<{ label: string; bytes: readonly number[] }> = [
  { label: 'a Windows executable', bytes: [0x4d, 0x5a] },
  { label: 'a Linux executable', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { label: 'a macOS executable', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: 'a Java archive or ZIP', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { label: 'a RAR archive', bytes: [0x52, 0x61, 0x72, 0x21] },
  { label: 'a 7-Zip archive', bytes: [0x37, 0x7a, 0xbc, 0xaf] },
  { label: 'a gzip archive', bytes: [0x1f, 0x8b] },
];

/** Active content that must never be inside an image served to a marker. */
const ACTIVE_CONTENT = ['<script', '<?php', '<!entity', 'javascript:', '<iframe'];

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR';

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, index) => bytes[index] === byte);
}

/**
 * The local inspector. The default, and honest about its limits.
 */
export function createLocalScanner(): ScanProvider {
  return {
    name: 'local-inspection',
    async scan({ bytes, mime }) {
      for (const signature of DANGEROUS_SIGNATURES) {
        if (startsWith(bytes, signature.bytes)) {
          return {
            status: 'infected',
            detail: `local-inspection: the file begins with the signature of ${signature.label}`,
          };
        }
      }

      const sniffed = sniffArtifactMime(bytes);
      if (sniffed === null) {
        return {
          status: 'infected',
          detail: 'local-inspection: the content is not one of the accepted file types',
        };
      }
      if (sniffed !== mime) {
        return {
          status: 'infected',
          detail: `local-inspection: stored as ${mime} but the content is ${sniffed}`,
        };
      }

      /**
       * Only the first and last 64 KB are read for active content.
       *
       * Metadata lives at both ends of every format here, a 25 MB scan on the
       * worker thread is real time, and a payload buried in the middle of a JPEG
       * is not reachable by any renderer anyway. Bounded work with a stated
       * reason beats unbounded work with none.
       */
      const window = 64 * 1024;
      const head = Buffer.from(bytes.subarray(0, window)).toString('latin1').toLowerCase();
      const tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - window)))
        .toString('latin1')
        .toLowerCase();

      if (head.includes(EICAR.toLowerCase()) || tail.includes(EICAR.toLowerCase())) {
        return { status: 'infected', detail: 'local-inspection: EICAR test signature' };
      }

      if (mime.startsWith('image/')) {
        for (const marker of ACTIVE_CONTENT) {
          if (head.includes(marker) || tail.includes(marker)) {
            return {
              status: 'infected',
              detail: `local-inspection: active content ("${marker}") inside an image`,
            };
          }
        }
      }

      return {
        status: 'clean',
        detail: 'local-inspection: no dangerous signature, type matches content',
      };
    },
  };
}

/**
 * A real scanner, over clamd's INSTREAM protocol.
 *
 * Enabled with `ARTIFACT_SCANNER=clamav` and `CLAMAV_URL=host:port`. Not wired
 * to a container in this pass because §14 puts external services at the
 * deployment step; what matters now is that the call site does not change when
 * it is, and that a deployment which sets the variable gets real scanning rather
 * than a config key that silently does nothing.
 */
export function createClamAvScanner(address: string): ScanProvider {
  return {
    name: 'clamav',
    async scan({ bytes }) {
      const [host, portText] = address.split(':');
      const port = Number(portText ?? 3310);
      if (!host || !Number.isFinite(port)) {
        return { status: 'error', detail: `clamav: CLAMAV_URL "${address}" is not host:port` };
      }

      try {
        const net = await import('node:net');
        return await new Promise<ScanResult>((resolve) => {
          const socket = net.createConnection({ host, port });
          let reply = '';

          const finish = (result: ScanResult) => {
            socket.destroy();
            resolve(result);
          };

          socket.setTimeout(20_000, () =>
            finish({ status: 'error', detail: 'clamav: timed out' }),
          );
          socket.on('error', (cause: Error) =>
            finish({ status: 'error', detail: `clamav: ${cause.message}` }),
          );
          socket.on('data', (chunk: Buffer) => {
            reply += chunk.toString('utf8');
          });
          socket.on('close', () => {
            const text = reply.trim();
            if (text.endsWith('OK')) {
              resolve({ status: 'clean', detail: 'clamav: OK' });
            } else if (text.includes('FOUND')) {
              resolve({ status: 'infected', detail: `clamav: ${text}` });
            } else {
              resolve({ status: 'error', detail: `clamav: unexpected reply "${text}"` });
            }
          });

          socket.on('connect', () => {
            socket.write('zINSTREAM\0');
            // INSTREAM: length-prefixed chunks, then a zero-length terminator.
            for (let offset = 0; offset < bytes.length; offset += 65_536) {
              const chunk = bytes.subarray(offset, offset + 65_536);
              const size = Buffer.alloc(4);
              size.writeUInt32BE(chunk.length, 0);
              socket.write(size);
              socket.write(chunk);
            }
            socket.write(Buffer.from([0, 0, 0, 0]));
          });
        });
      } catch (cause) {
        return {
          status: 'error',
          detail: `clamav: ${cause instanceof Error ? cause.message : 'unavailable'}`,
        };
      }
    },
  };
}

/** Accepts everything. For a deployment that has decided not to scan. */
export function createNoopScanner(): ScanProvider {
  return {
    name: 'none',
    async scan() {
      return { status: 'skipped', detail: 'none: scanning is disabled for this deployment' };
    },
  };
}

/**
 * The configured provider.
 *
 * Defaults to local inspection rather than to `none`, because a default of
 * "accept anything" is the one a deployment forgets to change.
 */
export function createScanner(): ScanProvider {
  const configured = (process.env.ARTIFACT_SCANNER ?? 'local').trim().toLowerCase();

  if (configured === 'clamav') {
    const address = (process.env.CLAMAV_URL ?? '').trim();
    if (address === '') {
      console.error('[scan] ARTIFACT_SCANNER=clamav but CLAMAV_URL is unset; using local inspection');
      return createLocalScanner();
    }
    return createClamAvScanner(address);
  }

  if (configured === 'none') return createNoopScanner();

  return createLocalScanner();
}
