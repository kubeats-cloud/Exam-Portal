/**
 * The icon set — the deployed KU Exam360 prototype's own SVG path data.
 *
 * ## These are a port, not a redraw
 *
 * Every `d` string in `ICON_PATHS` is copied verbatim from the `icons` object
 * in `docs/design/prototype/pages/app.js` (lines 2-3). The prototype draws all
 * 34 as one path element at 24x24, stroke 1.7, round caps and joins, and
 * `Icon` reproduces that exactly, so a glyph here and a glyph in the reference
 * are the same pixels. Do not tidy a path: a "cleaner" curve is a different
 * drawing.
 *
 * There are no emoji anywhere in this application. Where a screen in an earlier
 * pass used one, it uses the icon of the same name from this set.
 *
 * ## Why hand-written SVG and not a package
 *
 * The Content-Security-Policy built in `lib/security/headers.ts` is a
 * per-request nonce with `strict-dynamic`, and `font-src`/`img-src` are
 * deliberately narrow. An icon font or a CDN sprite sheet would be blocked; an
 * icon *package* would add a dependency to the `npm audit --audit-level=high`
 * CI gate for drawings we can inline.
 *
 * ## Accessibility
 *
 * Every icon is `aria-hidden` and has no title. They are decoration beside a
 * text label, without exception: nothing in this application is an icon-only
 * control whose meaning is carried by the drawing (section 10). Where a control
 * really is a glyph — the header's notification bell, a dialog's close button —
 * the BUTTON carries the accessible name, not the icon inside it.
 *
 * Presentational only. No module here reads a session or makes any decision.
 */

/** The prototype's `icons` object, verbatim. */
export const ICON_PATHS = {
  shield:
    'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z M9 12l2 2 4-4',
  home:
    'M3 10l9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M9 21v-8h6v8',
  file:
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h8',
  calendar:
    'M4 5h16v16H4z M16 3v4 M8 3v4 M4 10h16',
  chart:
    'M3 3v18h18 M8 16v-5 M13 16V7 M18 16V4',
  users:
    'M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M20 21v-2a4 4 0 0 0-3-4 M16 3a4 4 0 0 1 0 8',
  camera:
    'M3 7h4l2-3h6l2 3h4v14H3z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  check:
    'M5 12l4 4L19 6',
  clock:
    'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 6v6l4 2',
  settings:
    'M12 2v4 M12 18v4 M2 12h4 M18 12h4 M5 5l3 3 M16 16l3 3 M5 19l3-3 M16 8l3-3 M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10',
  search:
    'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16 M17 17l5 5',
  bell:
    'M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8 M10 20h4',
  plus:
    'M12 5v14 M5 12h14',
  upload:
    'M12 16V3 M7 8l5-5 5 5 M4 16v5h16v-5',
  download:
    'M12 3v13 M7 11l5 5 5-5 M4 17v4h16v-4',
  monitor:
    'M3 3h18v13H3z M12 16v5 M8 21h8',
  help:
    'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M9 9a3 3 0 1 1 4 3l-1 2 M12 17h.01',
  logout:
    'M10 17l5-5-5-5 M15 12H3 M15 3h6v18h-6',
  alert:
    'M12 3L2 21h20z M12 9v5 M12 17h.01',
  flag:
    'M5 22V3h12l-2 5 2 5H5',
  wifi:
    'M2 8a16 16 0 0 1 20 0 M5 12a11 11 0 0 1 14 0 M8 16a6 6 0 0 1 8 0 M12 20h.01',
  id:
    'M3 5h18v14H3z M7 10h4v4H7z M14 9h4 M14 13h4',
  close:
    'M6 6l12 12 M18 6L6 18',
  chev:
    'M9 6l6 6-6 6',
  book:
    'M3 4h8a3 3 0 0 1 3 3v14a4 4 0 0 0-4-3H3z M14 7a3 3 0 0 1 3-3h4v14h-3a4 4 0 0 0-4 3',
  eye:
    'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
  qr:
    'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h3v3h4v4h-7z',
  user:
    'M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10 M3 22v-2a9 9 0 0 1 18 0v2',
  lock:
    'M5 10h14v11H5z M8 10V6a4 4 0 0 1 8 0v4',
  image:
    'M3 3h18v18H3z M3 16l6-6 5 5 3-3 4 4 M16 7h.01',
  mail:
    'M3 5h18v14H3z M3 5l9 8 9-8',
  edit:
    'M4 20l4-1 12-12-4-4L4 15z M14 5l4 4',
  trash:
    'M4 6h16 M8 6V3h8v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',
  grid:
    'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
} as const;

/** Every drawing this application can render. */
export type IconName = keyof typeof ICON_PATHS;

export interface IconProps {
  /** Side length. A number is pixels, matching the prototype's `ic(name, size)`. */
  size?: number | string;
  className?: string;
}

/**
 * The prototype's `ic()`.
 *
 * One `<path>` holding every subpath, exactly as the reference emits it — which
 * is why a few glyphs (`check`, `chev`, `flag`) are a single stroke with no
 * fill and look right anyway.
 */
export function Icon({
  name,
  size = 19,
  className,
}: IconProps & { name: IconName }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

/* ---------------------------------------------------------------------------
 * Named components.
 *
 * The application has referred to its icons by these names since Pass 0; they
 * are thin wrappers so that porting the drawings did not mean editing ninety
 * call sites. Where the prototype's vocabulary is shorter than ours (`edit` is
 * our pencil, `chev` our chevron) the wrapper is where the two names meet.
 * ------------------------------------------------------------------------ */

export const HomeIcon = (p: IconProps) => <Icon {...p} name="home" />;
export const FileTextIcon = (p: IconProps) => <Icon {...p} name="file" />;
export const CalendarIcon = (p: IconProps) => <Icon {...p} name="calendar" />;
export const ChartIcon = (p: IconProps) => <Icon {...p} name="chart" />;
export const BookIcon = (p: IconProps) => <Icon {...p} name="book" />;
export const UserIcon = (p: IconProps) => <Icon {...p} name="user" />;
export const UsersIcon = (p: IconProps) => <Icon {...p} name="users" />;
export const HelpIcon = (p: IconProps) => <Icon {...p} name="help" />;
export const ShieldIcon = (p: IconProps) => <Icon {...p} name="shield" />;
export const MonitorIcon = (p: IconProps) => <Icon {...p} name="monitor" />;
export const IdCardIcon = (p: IconProps) => <Icon {...p} name="id" />;
export const UploadIcon = (p: IconProps) => <Icon {...p} name="upload" />;
export const DownloadIcon = (p: IconProps) => <Icon {...p} name="download" />;
export const PlusIcon = (p: IconProps) => <Icon {...p} name="plus" />;
export const PencilIcon = (p: IconProps) => <Icon {...p} name="edit" />;
export const EyeIcon = (p: IconProps) => <Icon {...p} name="eye" />;
export const SearchIcon = (p: IconProps) => <Icon {...p} name="search" />;
export const BellIcon = (p: IconProps) => <Icon {...p} name="bell" />;
export const AlertIcon = (p: IconProps) => <Icon {...p} name="alert" />;
export const CheckIcon = (p: IconProps) => <Icon {...p} name="check" />;
export const ClockIcon = (p: IconProps) => <Icon {...p} name="clock" />;
export const WifiIcon = (p: IconProps) => <Icon {...p} name="wifi" />;
export const ImageIcon = (p: IconProps) => <Icon {...p} name="image" />;
export const SettingsIcon = (p: IconProps) => <Icon {...p} name="settings" />;
export const LockIcon = (p: IconProps) => <Icon {...p} name="lock" />;
export const LoginIcon = (p: IconProps) => <Icon {...p} name="logout" />;
export const ChevronRightIcon = (p: IconProps) => <Icon {...p} name="chev" />;
export const MailIcon = (p: IconProps) => <Icon {...p} name="mail" />;
export const CodeIcon = (p: IconProps) => <Icon {...p} name="grid" />;
export const CameraIcon = (p: IconProps) => <Icon {...p} name="camera" />;
export const FlagIcon = (p: IconProps) => <Icon {...p} name="flag" />;
export const CloseIcon = (p: IconProps) => <Icon {...p} name="close" />;
export const QrIcon = (p: IconProps) => <Icon {...p} name="qr" />;
export const TrashIcon = (p: IconProps) => <Icon {...p} name="trash" />;
export const GridIcon = (p: IconProps) => <Icon {...p} name="grid" />;
export const LogoutIcon = (p: IconProps) => <Icon {...p} name="logout" />;
