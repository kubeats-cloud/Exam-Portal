/**
 * Karnavati University brand furniture.
 *
 * ## The one place artwork is named
 *
 * `BRAND_ASSETS` is the only place in the application where a brand image path
 * is written down. Every surface reaches for these constants, so swapping KU's
 * official artwork in is replacing a file in `public/assets/brand/` — and, if
 * the extension changes, editing one string here. See
 * `public/assets/brand/README.md`.
 *
 * Brand COLOUR is not here: it lives entirely in the custom properties in
 * `app/globals.css`. Artwork and colour are swappable independently.
 *
 * ## These are the deployed prototype's own bytes
 *
 * All five files are the KU Exam360 prototype's originals, unmodified. The
 * university emblem, its wordmark and the NAAC Grade A+ badge are ONE composite
 * raster — `ku-naac.webp` — exactly as the deployed portal ships them; there is
 * no separate logo file and no separate badge file, so there is nothing here to
 * compose from two marks. The prototype renders that single image at every
 * lockup: login, every workspace header and the exam runner.
 *
 * Presentational only. Nothing in this module reads a session, makes an access
 * decision, or talks to the network.
 */

export const BRAND_ASSETS = {
  /**
   * The combined Karnavati University emblem + wordmark + NAAC Grade A+ badge.
   * Login panel, every workspace header, the exam runner. 1036 x 367.
   */
  naac: '/assets/brand/ku-naac.webp',
  /** Full-height photograph on the sign-in split screen. 1171 x 579. */
  campusEvening: '/assets/brand/campus-evening.webp',
  /** Aerial site plan behind the student dashboard hero. 842 x 625. */
  campusAerial: '/assets/brand/campus-aerial.webp',
  /** Help-centre banner, shared by student and invigilator. 1000 x 600. */
  campusDay: '/assets/brand/campus-day.webp',
  /** Branded campus collage on readiness step 1. 1672 x 941. */
  campusCollage: '/assets/brand/campus-collage.png',
} as const;

/** The institution and product names, in one place for the same reason. */
export const BRAND_TEXT = {
  institution: 'Karnavati University',
  /** The big half of the header wordmark. */
  wordmark: 'Exam360',
  /** The small half, under it. */
  portal: 'Examination Portal',
  product: 'KU Exam360',
  accreditation: 'Karnavati University, NAAC Grade A+ accredited university',
} as const;

/**
 * The brand lockup: the one composite image, exactly as the prototype's
 * `brand()` emits it.
 *
 * It carries real alt text rather than being decorative — an institution's name
 * and its accreditation grade are information, not ornament, and a candidate
 * using a screen reader is entitled to both.
 */
export function BrandLockup() {
  return (
    <div className="brand">
      {/*
        Plain <img>, not next/image: a same-origin static raster the optimiser
        would add a request and a layout shift to save nothing on.
      */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={BRAND_ASSETS.naac} alt={BRAND_TEXT.accreditation} />
    </div>
  );
}

/** The prototype draws one mark everywhere, so the compact mark is the mark. */
export const BrandMark = BrandLockup;

/**
 * The accreditation lockup on its own. Kept as a distinct name because several
 * screens ask for "the badge"; it is the same composite image.
 */
export const NaacBadge = BrandLockup;

/** Initials for an avatar — never more than two letters. */
export function initialsOf(name: string, fallback: string): string {
  const source = name.trim() || fallback.trim();
  const parts = source.split(/[\s.@_-]+/u).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + second).toUpperCase() || '?';
}

/**
 * A slim branded bar for the standalone student screens — the pre-exam flow,
 * the receipt, the phone capture hand-off, the refusal pages.
 *
 * Those screens sit OUTSIDE `AppShell` (the runner deliberately has no console
 * nav, and the capture page has no session at all), so without this the portal
 * would lose its identity on exactly the screens a candidate is most anxious
 * on. Quiet by design: the mark and nothing to wander into mid-exam.
 */
export function ExamBrandBar() {
  return (
    <div className="exam-brandbar">
      <BrandLockup />
    </div>
  );
}
