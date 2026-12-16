'use client';

import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

/**
 * A QR code, as inline SVG (Pass 8 — §15.2's phone hand-off).
 *
 * ## The dependency
 *
 * `qrcode-generator` — Kazuhiko Arase's reference implementation, MIT, **zero
 * dependencies**, 597 KB on disk and a single module in the bundle. The
 * alternative on npm, `qrcode`, pulls `yargs`, `pngjs` and `dijkstrajs` for a CLI
 * this product has no use for; the Pass 6 reasoning about `unpdf` versus
 * `pdfjs-dist` applies unchanged. Hand-rolling it was the other option and was
 * rejected: a QR encoder is Reed–Solomon error correction, and a subtly wrong
 * one produces a code that scans on the developer's phone and not on a
 * candidate's.
 *
 * ## Rendered as SVG, not canvas
 *
 * It prints, it scales to whatever a lab monitor is set to, it needs no ref and
 * no effect, and it is in the DOM for a Playwright assertion to read. A canvas
 * would be none of those things.
 *
 * ## Error correction level
 *
 * 'M' (≈15%). A URL of this length fits comfortably, and a screen is a clean
 * scanning surface — 'H' would buy resilience against dirt and damage that a
 * monitor does not suffer, at the cost of a denser code that a cheap phone
 * camera finds harder.
 */
export function QrCode({
  value,
  size = 220,
  label,
}: {
  value: string;
  /** Rendered edge length in CSS pixels. */
  size?: number;
  /** The accessible name. A QR code with no text alternative is a dead end. */
  label: string;
}) {
  const path = useMemo(() => {
    // typeNumber 0 = "choose the smallest version that fits".
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();

    const count = qr.getModuleCount();
    const parts: string[] = [];

    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) {
        if (qr.isDark(row, column)) {
          parts.push(`M${column} ${row}h1v1h-1z`);
        }
      }
    }

    return { d: parts.join(''), count };
  }, [value]);

  /** The quiet zone. Four modules, as the specification requires. */
  const quiet = 4;
  const extent = path.count + quiet * 2;

  return (
    <svg
      className="qr-code"
      width={size}
      height={size}
      viewBox={`0 0 ${extent} ${extent}`}
      role="img"
      aria-label={label}
      data-testid="qr-code"
      data-modules={path.count}
      shapeRendering="crispEdges"
    >
      {/* The light ground is part of the code: a transparent QR on a dark page
          does not scan. */}
      <rect width={extent} height={extent} fill="#ffffff" />
      <g transform={`translate(${quiet} ${quiet})`} fill="#000000">
        <path d={path.d} />
      </g>
    </svg>
  );
}
