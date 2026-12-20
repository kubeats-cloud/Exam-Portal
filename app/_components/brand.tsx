/**
 * Karnavati University brand furniture (Pass 14).
 *
 * ## The one place artwork is named
 *
 * `BRAND_ASSETS` is the only place in the application where a brand image path
 * is written down. Every surface reaches for these constants, so swapping KU's
 * official artwork in is replacing a file in `public/assets/brand/` — and, if
 * the extension changes, editing one string here. See
 * `public/assets/brand/README.md`.
 *
 * Brand COLOUR is not here: it lives entirely in the `--ku-*` custom properties
 * in `app/globals.css`. Artwork and colour are swappable independently.
 *
 * Presentational only. Nothing in this module reads a session, makes an access
 * decision, or talks to the network.
 */

export const BRAND_ASSETS = {
  /** Square flame mark. Header, login panel. */
  logo: '/assets/brand/ku-flame-logo.svg',
  /** Wide accreditation badge, ~3.3:1. */
  naac: '/assets/brand/naac-a-plus-badge.svg',
  /** Landscape campus photograph behind hero banners. */
  campus: '/assets/brand/campus-hero.svg',
} as const;

/** The institution and product names, in one place for the same reason. */
export const BRAND_TEXT = {
  institution: 'Karnavati University',
  product: 'KU Exam360',
  portal: 'Examination Portal',
  accreditation: 'NAAC Accredited · Grade A+',
} as const;

/**
 * The flame mark plus the "Examination Portal / KU Exam360" wordmark.
 *
 * `decorative` drops the logo out of the accessibility tree — correct when the
 * wordmark beside it already says the same words, so a screen reader does not
 * read the institution's name twice in a row.
 */
export function BrandMark({ decorative = true }: { decorative?: boolean }) {
  return (
    <span className="brand">
      {/*
        A plain <img>, not next/image: these are small static SVGs served from
        the same origin, so the optimiser would add a request and a layout
        shift to save nothing. The dimensions are set so nothing reflows.
      */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="brand-logo"
        src={BRAND_ASSETS.logo}
        alt={decorative ? '' : BRAND_TEXT.institution}
        aria-hidden={decorative || undefined}
        width={32}
        height={32}
      />
      <span className="brand-words">
        <span className="brand-name">{BRAND_TEXT.portal}</span>
        <span className="brand-sub">{BRAND_TEXT.product}</span>
      </span>
    </span>
  );
}

/**
 * The NAAC Grade A+ badge.
 *
 * Carries real alt text rather than being decorative: an accreditation grade is
 * information about the institution, not ornament, and a candidate using a
 * screen reader is entitled to it.
 */
export function NaacBadge() {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="brand-badge"
      src={BRAND_ASSETS.naac}
      alt={BRAND_TEXT.accreditation}
      width={132}
      height={40}
    />
  );
}

/**
 * The campus photograph used as a hero background.
 *
 * Always `alt=""`: it sits behind a navy wash with text over it, so it is
 * decoration. A description would interrupt the heading it is behind.
 */
export function CampusBackdrop() {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img className="hero-media" src={BRAND_ASSETS.campus} alt="" aria-hidden="true" />
  );
}

/** Initials for the header avatar — never more than two letters. */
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
 * Those screens sit OUTSIDE `ConsoleShell` (the runner deliberately has no
 * console nav, and the capture page has no session at all), so without this the
 * portal would lose its identity on exactly the screens a candidate is most
 * anxious on. It is quiet by design: a mark, a wordmark and the accreditation
 * badge — no navigation to wander into mid-exam.
 */
export function ExamBrandBar() {
  return (
    <div className="exam-brandbar">
      <BrandMark />
      <span className="app-header-spacer" />
      <NaacBadge />
    </div>
  );
}
