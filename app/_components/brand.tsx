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
 * Brand COLOUR is not here: it lives entirely in the `--ku-*` custom properties
 * in `app/globals.css`. Artwork and colour are swappable independently.
 *
 * Presentational only. Nothing in this module reads a session, makes an access
 * decision, or talks to the network.
 */

/*
  ## TEMPORARY STOCK PHOTOGRAPHY — replace before launch
  ------------------------------------------------------------------------
  The three `campus*` images below are STOCK placeholders, not Karnavati
  University. They are licensed for commercial use with no attribution
  required (Unsplash License), so they are safe to ship in the interim, but
  they show OTHER institutions' buildings and must be swapped for official KU
  photography before this portal goes live. See NOTICE-ASSETS.md in the
  repository root for each photograph's source URL and photographer.

  Swapping them is editing the three paths here and nothing else.

  The `logo` and `naac` marks are a different problem and are deliberately NOT
  stock: a stand-in university logo would misrepresent the institution rather
  than merely under-represent it. They remain hand-drawn approximations until
  KU's real artwork is supplied, and they are tracked separately.
*/
export const BRAND_ASSETS = {
  /** Flame mark over the KARNAVATI UNIVERSITY wordmark. Header, login panel. */
  logo: '/assets/brand/ku-flame-logo.svg',
  /** NAAC Grade A+ accreditation lockup. */
  naac: '/assets/brand/naac-a-plus-badge.svg',
  /** Portrait crop (3:4) behind the login panel. TEMPORARY STOCK. */
  campusLogin: '/assets/brand/campus-login.jpg',
  /** Wide aerial (8:3) behind the dashboard hero. TEMPORARY STOCK. */
  campusAerial: '/assets/brand/campus-aerial.jpg',
  /** Landscape crop (4:3) for the help banner. TEMPORARY STOCK. */
  campusHelp: '/assets/brand/campus-help.jpg',
} as const;

/** The institution and product names, in one place for the same reason. */
export const BRAND_TEXT = {
  institution: 'Karnavati University',
  /** The big half of the header wordmark. */
  wordmark: 'Exam360',
  /** The small half, under it. */
  portal: 'Examination Portal',
  product: 'KU Exam360',
  accreditation: 'NAAC Grade A+ — Accredited University',
} as const;

/**
 * The full header lockup: KU mark · rule · NAAC badge · rule · Exam360 wordmark.
 *
 * The two images carry real alt text rather than being decorative — an
 * institution's name and its accreditation grade are information, not ornament,
 * and a candidate using a screen reader is entitled to both. The wordmark that
 * follows is live text, so it needs no alternative of its own.
 */
export function BrandLockup() {
  return (
    <span className="brand-lockup">
      {/*
        Plain <img>, not next/image: these are small same-origin static SVGs, so
        the optimiser would add a request and a layout shift to save nothing.
        Dimensions are set so nothing reflows while they load.
      */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="brand-logo"
        src={BRAND_ASSETS.logo}
        alt={BRAND_TEXT.institution}
        width={92}
        height={64}
      />
      <span className="brand-rule" aria-hidden="true" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="brand-badge"
        src={BRAND_ASSETS.naac}
        alt={BRAND_TEXT.accreditation}
        width={164}
        height={56}
      />
      <span className="brand-rule brand-rule-tall" aria-hidden="true" />
      <span className="brand-words">
        <span className="brand-name">{BRAND_TEXT.wordmark}</span>
        <span className="brand-sub">{BRAND_TEXT.portal}</span>
      </span>
    </span>
  );
}

/**
 * The compact mark — flame plus wordmark, no accreditation badge.
 *
 * Used where the full lockup does not fit or would be noise: the standalone
 * exam chrome, the phone capture hand-off, the refusal pages.
 */
export function BrandMark() {
  return (
    <span className="brand-lockup brand-lockup-compact">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="brand-logo"
        src={BRAND_ASSETS.logo}
        alt={BRAND_TEXT.institution}
        width={92}
        height={64}
      />
      <span className="brand-rule brand-rule-tall" aria-hidden="true" />
      <span className="brand-words">
        <span className="brand-name">{BRAND_TEXT.wordmark}</span>
        <span className="brand-sub">{BRAND_TEXT.portal}</span>
      </span>
    </span>
  );
}

/**
 * The NAAC Grade A+ badge on its own, for the login panel.
 */
export function NaacBadge() {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="brand-badge"
      src={BRAND_ASSETS.naac}
      alt={BRAND_TEXT.accreditation}
      width={164}
      height={56}
    />
  );
}

/**
 * The campus photograph used as a hero background.
 *
 * Always `alt=""`: it sits behind a red wash with text over it, so it is
 * decoration. A description would interrupt the heading it is behind.
 *
 * `variant` picks the crop rather than the subject — each surface has a very
 * different aspect ratio, and letting one wide file serve a portrait panel is
 * what produces the "zoomed into a wall" look. A file per shape, chosen here.
 */
export function CampusBackdrop({
  variant = 'aerial',
}: {
  variant?: 'aerial' | 'login' | 'help';
}) {
  const src =
    variant === 'login'
      ? BRAND_ASSETS.campusLogin
      : variant === 'help'
        ? BRAND_ASSETS.campusHelp
        : BRAND_ASSETS.campusAerial;

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img className="hero-media" src={src} alt="" aria-hidden="true" />
  );
}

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
 * on. It is quiet by design: a mark and a wordmark — no navigation to wander
 * into mid-exam.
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
