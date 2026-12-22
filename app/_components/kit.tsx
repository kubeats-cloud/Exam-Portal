import Link from 'next/link';
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  Icon,
  type IconName,
  type IconProps,
  SearchIcon,
  UploadIcon,
} from './icons';
import { FilteredTable } from './filtered-table';

/**
 * The component kit — the deployed KU Exam360 prototype's components, as React.
 *
 * ## What each of these is
 *
 * Every component below emits the markup and class names of one helper in
 * `docs/design/prototype/pages/app.js`, so a screen assembled from the kit and
 * the same screen in the reference are the same DOM:
 *
 *   PageHeader  → `head()`        Card       → `panel()`     StatCard → `metric()`
 *   Button      → `btn()`         StatusBadge→ `badge()`     DataTable→ `table()`
 *   FormField   → `field()`       SearchBox  → `search()`    Modal    → `modal()`
 *   CheckRow    → `.check-row`    EventItem  → `.event`      Toggle   → `.toggle`
 *   Hero        → `.hero` / `.campus-hero`  WizardRail → `.steps`
 *
 * The props are the application's, unchanged from Pass 14, so porting the
 * drawings did not mean editing every call site; what changed is what comes out
 * the other end. Where the prototype offers a visual variant our pages did not
 * have a word for (`metric`'s icon colour, `badge`'s six grounds), the existing
 * `tone` / `variant` vocabulary maps onto it in one place — the two tables at
 * the top of this file.
 *
 * Pages compose these and style nothing of their own. That consistency is the
 * whole point of the rebuild.
 *
 * Presentational only. Nothing here reads a session, makes an access decision,
 * or talks to the network.
 */

/* ---------------------------------------------------------------------------
 * The two mapping tables
 * ------------------------------------------------------------------------ */

export type Tone = 'accent' | 'ok' | 'warn' | 'danger' | 'info' | 'purple' | 'neutral';

/**
 * Our tone → the prototype's `.metric-icon` / `.rail-icon` ground.
 *
 * `accent` and `neutral` both land on the default (a gold chip in the effective
 * theme) because that is what the reference's unqualified `metric(...)` call
 * draws — most tiles on most screens.
 */
const TONE_CLASS: Record<Tone, string> = {
  accent: '',
  neutral: '',
  ok: 'green',
  warn: 'amber',
  danger: 'red',
  info: 'teal',
  purple: 'purple',
};

export type BadgeVariant = 'success' | 'warning' | 'danger' | 'neutral' | 'info';

/** Our badge variant → the prototype's `.badge` ground. */
const BADGE_CLASS: Record<BadgeVariant, string> = {
  success: 'green',
  warning: 'amber',
  danger: 'red',
  neutral: 'gray',
  info: 'blue',
};

type IconComponent = (props: IconProps) => React.JSX.Element;

/* ---------------------------------------------------------------------------
 * Page furniture — `head()`, `panel()`, the grids
 * ------------------------------------------------------------------------ */

/** Big title, muted subtitle, optional right-aligned actions. */
export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string | undefined;
  actions?: React.ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
      </div>
      <div className="actions">{actions}</div>
    </div>
  );
}

/**
 * A white card: the prototype's `panel()`.
 *
 * `title` renders an `<h2>`; `aside` sits opposite it on the same row, which is
 * where the reference puts a "View all" link, a filter select or an Export
 * button.
 */
export function Card({
  title,
  aside,
  children,
  className,
  ...rest
}: {
  title?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string | undefined;
} & React.HTMLAttributes<HTMLElement>) {
  return (
    <section className={className ? `panel ${className}` : 'panel'} {...rest}>
      {title || aside ? (
        <div className="panel-head">
          {title ? <h2>{title}</h2> : <span />}
          {aside ?? null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Equal-width card row. `cols` caps it; it collapses on narrow viewports. */
export function CardGrid({
  cols = 2,
  className,
  children,
}: {
  cols?: 2 | 3 | 4;
  className?: string | undefined;
  children: React.ReactNode;
}) {
  return <div className={`grid g${cols}${className ? ` ${className}` : ''}`}>{children}</div>;
}

/** The reference's `.grid.split` — a wide column beside a narrow rail. */
export function SplitGrid({
  className,
  children,
}: {
  className?: string | undefined;
  children: React.ReactNode;
}) {
  return <div className={`grid split${className ? ` ${className}` : ''}`}>{children}</div>;
}

/** A vertical stack with the reference's gap. */
export function Stack({ children }: { children: React.ReactNode }) {
  return <div className="stack">{children}</div>;
}

/** The hairline divider the reference puts between a panel's halves. */
export function Divider() {
  return <div className="line" />;
}

/* ---------------------------------------------------------------------------
 * Stat cards — `metric()`
 * ------------------------------------------------------------------------ */

/**
 * Label, tinted square icon, big number, caption.
 *
 * The number is `--heading` at every tone, never the tone's own colour: a
 * figure is data, and tinting it would say something about the value that the
 * tone (which describes the CATEGORY) does not mean. Only the icon chip is
 * tinted, which is exactly what the reference does.
 */
export function StatCard({
  label,
  value,
  caption,
  tone = 'neutral',
  icon: IconComp,
  ...rest
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  caption?: React.ReactNode;
  tone?: Tone;
  icon?: IconComponent | undefined;
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="panel metric" {...rest}>
      <div className="row between">
        <span className="muted">{label}</span>
        {IconComp ? (
          <span className={`metric-icon ${TONE_CLASS[tone]}`.trim()} aria-hidden="true">
            <IconComp />
          </span>
        ) : null}
      </div>
      <div className="num">{value}</div>
      {caption ? <small>{caption}</small> : null}
    </div>
  );
}

/** The four-across row the dashboards open with. */
export function StatRow({
  className,
  children,
}: {
  className?: string | undefined;
  children: React.ReactNode;
}) {
  return <div className={`grid g4${className ? ` ${className}` : ''}`}>{children}</div>;
}

/* ---------------------------------------------------------------------------
 * Status badge — `badge()`
 * ------------------------------------------------------------------------ */

/**
 * A status chip: tinted ground plus darker text, from the prototype's own
 * `.badge` colours.
 *
 * `dot` adds a filled circle before the label so the variants differ by more
 * than hue — the same rule the runner's palette follows (§10): a chip is never
 * distinguished by colour alone where the word in it might be read quickly.
 */
export function StatusBadge({
  variant = 'neutral',
  children,
  dot = false,
  ...rest
}: {
  variant?: BadgeVariant;
  children: React.ReactNode;
  dot?: boolean;
} & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className={`badge ${BADGE_CLASS[variant]}`} {...rest}>
      {dot ? <span className="status-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** A neutral meta tag — "30 questions", "Remote", "Semester V". */
export function MetaTag({ children }: { children: React.ReactNode }) {
  return <span className="badge gray">{children}</span>;
}

/* ---------------------------------------------------------------------------
 * Buttons — `btn()`
 * ------------------------------------------------------------------------ */

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

/** Our variant → the prototype's `.btn` modifier. */
const BUTTON_CLASS: Record<ButtonVariant, string> = {
  primary: 'primary',
  secondary: 'outline',
  danger: 'danger',
  ghost: 'ghost',
};

type ButtonOwnProps = {
  variant?: ButtonVariant;
  icon?: IconComponent | undefined;
  size?: 'md' | 'sm';
};

function buttonClass(variant: ButtonVariant, size: 'md' | 'sm'): string {
  /* The reference has no small button; a table's action buttons are shrunk by
     `.table button.btn{min-height:32px}` in the stylesheet, so `size` sets the
     hook that rule and the kit's own CSS read rather than a second variant. */
  return ['btn', BUTTON_CLASS[variant], size === 'sm' ? 'btn-small' : ''].filter(Boolean).join(' ');
}

/**
 * Solid crimson (primary) or white-with-border (secondary), both with an
 * optional leading icon.
 *
 * It renders a real `<button>`; `ButtonLink` below is the same thing shaped as
 * a link. They are deliberately two components rather than one with an `as`
 * prop, because a control that navigates and a control that acts are different
 * things to a keyboard and a screen reader, and choosing between them should be
 * a decision at the call site.
 */
export function Button({
  variant = 'primary',
  icon: IconComp,
  size = 'md',
  className,
  children,
  ...rest
}: ButtonOwnProps & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const cls = buttonClass(variant, size);
  return (
    <button className={className ? `${cls} ${className}` : cls} type="button" {...rest}>
      {IconComp ? <IconComp size={17} /> : null}
      {children}
    </button>
  );
}

/*
  The link-shaped variants take an EXPLICIT prop list rather than spreading
  `AnchorHTMLAttributes`. Under `exactOptionalPropertyTypes` a spread of the
  whole anchor surface is not assignable to next/link's props — every optional
  handler arrives as `T | undefined` where Link wants `T`. Naming the few
  attributes these actually need is both the fix and a smaller API.
*/
interface LinkExtras {
  /** Test hooks. Every E2E selector in the suite is one of these. */
  'data-testid'?: string;
  id?: string;
  title?: string;
  target?: string;
  rel?: string;
  'aria-label'?: string;
  prefetch?: false;
}

/** A link that looks like a Button. */
export function ButtonLink({
  variant = 'primary',
  icon: IconComp,
  size = 'md',
  className,
  children,
  href,
  ...rest
}: ButtonOwnProps & {
  href: string;
  children: React.ReactNode;
  className?: string | undefined;
} & LinkExtras) {
  const cls = buttonClass(variant, size);
  return (
    <Link className={className ? `${cls} ${className}` : cls} href={href} {...rest}>
      {IconComp ? <IconComp size={17} /> : null}
      {children}
    </Link>
  );
}

/** The quiet icon+label link the reference uses in a table's action column. */
export function ActionLink({
  href,
  icon: IconComp,
  children,
  ...rest
}: {
  href: string;
  icon?: IconComponent | undefined;
  children: React.ReactNode;
} & LinkExtras) {
  return (
    <Link className="btn ghost" href={href} {...rest}>
      {IconComp ? <IconComp size={17} /> : null}
      {children}
    </Link>
  );
}

/** An icon-only control. The accessible name lives on the button, never inside. */
export function IconButton({
  icon,
  label,
  className,
  ...rest
}: {
  icon: IconName;
  label: string;
  className?: string | undefined;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={className ? `icon-btn ${className}` : 'icon-btn'}
      type="button"
      aria-label={label}
      {...rest}
    >
      <Icon name={icon} />
    </button>
  );
}

/* ---------------------------------------------------------------------------
 * Data table — `table()` and `search()`
 * ------------------------------------------------------------------------ */

/** The reference's search box: an icon and a borderless input in one shell. */
export function SearchBox({
  placeholder = 'Search records',
  ...rest
}: { placeholder?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="search">
      <SearchIcon size={17} />
      <input type="search" placeholder={placeholder} aria-label={placeholder} {...rest} />
    </div>
  );
}

/**
 * The panel-wrapped table nearly every list page uses.
 *
 * `search` renders the reference's search box, which filters the rows ALREADY ON
 * THE PAGE (`FilteredTable`). It is not a server search: a page that loads only
 * its latest 200 rows searches those 200.
 *
 * The table scrolls inside its own container rather than widening the page: a
 * result sheet with eight columns must not make the whole console scroll
 * sideways.
 */
export function DataTable({
  title,
  aside,
  search,
  toolbar,
  head,
  children,
  empty,
  ...rest
}: {
  title?: React.ReactNode;
  aside?: React.ReactNode;
  /** Placeholder text; omit for no search box. */
  search?: string | undefined;
  /** Rendered opposite the search box — the reference puts Export there. */
  toolbar?: React.ReactNode;
  head: React.ReactNode[];
  children: React.ReactNode;
  /** Shown instead of the table when there are no rows. */
  empty?: React.ReactNode;
} & React.HTMLAttributes<HTMLElement>) {
  const hasRows = Array.isArray(children) ? children.length > 0 : Boolean(children);

  const table = (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {/* The header cells are a fixed, page-authored list; there is
                no identity to key on and the list never reorders. */}
            {head.map((cell, index) => (
              <th key={index} scope="col">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );

  return (
    <Card title={title} aside={aside} {...rest}>
      {hasRows && search ? (
        <FilteredTable placeholder={search} toolbar={toolbar}>
          {table}
        </FilteredTable>
      ) : (
        <>
          {toolbar ? (
            <div className="row between" style={{ marginBottom: 16 }}>
              <span />
              {toolbar}
            </div>
          ) : null}
          {hasRows ? table : <div className="empty">{empty ?? 'Nothing to show yet.'}</div>}
        </>
      )}
    </Card>
  );
}

/** A table cell's two-line form: a bold primary over a muted secondary. */
export function CellStack({
  primary,
  secondary,
}: {
  primary: React.ReactNode;
  secondary?: React.ReactNode;
}) {
  return (
    <>
      <b>{primary}</b>
      {secondary ? (
        <>
          <br />
          <small>{secondary}</small>
        </>
      ) : null}
    </>
  );
}

/* ---------------------------------------------------------------------------
 * Rows and events
 * ------------------------------------------------------------------------ */

/** The reference's `.check-row`: a label on the left, a value or control right. */
export function CheckRow({
  children,
  ...rest
}: { children: React.ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="check-row" {...rest}>
      {children}
    </div>
  );
}

/** `.check-row` in its commonest shape: a label and a bold value. */
export function FactRow({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="check-row">
      <span>{label}</span>
      <b>{children}</b>
    </div>
  );
}

/** The reference's `.event`: an icon chip, a title, a line under it. */
export function EventItem({
  icon: IconComp = AlertIcon,
  tone = 'warn',
  title,
  detail,
  time,
  children,
}: {
  icon?: IconComponent | undefined;
  tone?: Tone;
  title: React.ReactNode;
  detail?: React.ReactNode;
  time?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="event">
      <span className={`metric-icon ${TONE_CLASS[tone]}`.trim()} aria-hidden="true">
        <IconComp />
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="row between">
          <b>{title}</b>
          {time ? <small>{time}</small> : null}
        </div>
        {detail ? <p className="small">{detail}</p> : null}
        {children}
      </div>
    </div>
  );
}

/** The reference's alias for the same thing, kept so Pass 14 call sites resolve. */
export const RailItem = EventItem;

/** The calendar chip in the schedule rail: day number over the month. */
export function DateChip({ day, month }: { day: React.ReactNode; month: React.ReactNode }) {
  return (
    <div className="calendar-date">
      <b>{day}</b>
      <small>{month}</small>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Hero — `.hero` and `.campus-hero`
 * ------------------------------------------------------------------------ */

/**
 * The banner at the top of a dashboard.
 *
 * Two variants, both the prototype's:
 *
 * `campus` is the student dashboard's — the aerial photograph with a crimson
 * gradient over it and two coloured waves in the corner. The photograph is a
 * CSS background, exactly as the reference has it, which is what keeps the
 * white text above AA no matter which picture is dropped in: the wash's opacity
 * is fixed in the stylesheet rather than being a property of the image.
 *
 * `solid` is the crimson gradient on its own, used everywhere else.
 */
export function Hero({
  variant = 'solid',
  eyebrow,
  title,
  meta,
  actions,
  aside,
  children,
}: {
  variant?: 'campus' | 'solid';
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  /** The row of date/time/mode items under the title. */
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  /** Rendered opposite the copy — the reference puts a big glyph or figure there. */
  aside?: React.ReactNode;
  children?: React.ReactNode;
}) {
  if (variant === 'campus') {
    return (
      <section className="hero campus-hero">
        <div className="hero-copy">
          <div className="gold-rule" />
          {eyebrow ? <small>{eyebrow}</small> : null}
          <h2>{title}</h2>
          {meta ? <p>{meta}</p> : null}
          {children}
          {actions ? <div className="row spaced">{actions}</div> : null}
        </div>
        <div className="hero-wave yellow-wave" />
        <div className="hero-wave orange-wave" />
      </section>
    );
  }

  return (
    <section className="hero">
      <div>
        {eyebrow ? <small>{eyebrow}</small> : null}
        <h2>{title}</h2>
        {meta ? <p>{meta}</p> : null}
        {children}
        {actions ? <div className="row spaced">{actions}</div> : null}
      </div>
      {aside}
    </section>
  );
}

/** One item in a Hero's meta row. */
export function HeroMeta({
  icon: IconComp,
  children,
}: {
  icon?: IconComponent | undefined;
  children: React.ReactNode;
}) {
  return (
    <>
      {IconComp ? <IconComp size={17} /> : null} {children}
    </>
  );
}

/** The small white pill the campus hero carries beside its button. */
export function HeroStatus({ children }: { children: React.ReactNode }) {
  return <span className="hero-status">{children}</span>;
}

/* ---------------------------------------------------------------------------
 * Notes, progress, charts
 * ------------------------------------------------------------------------ */

/**
 * The reference's `.notice`: the rounded box carrying a caveat or a limitation.
 *
 * This is where the portal states what a control does NOT do — a habit the
 * codebase has held since Pass 6, and it needs somewhere to live on screen.
 */
export function InfoNote({
  tone = 'neutral',
  icon: IconComp,
  children,
}: {
  tone?: 'neutral' | 'warn' | 'ok' | 'danger';
  icon?: IconComponent | undefined;
  children: React.ReactNode;
}) {
  const Resolved = IconComp ?? (tone === 'warn' || tone === 'danger' ? AlertIcon : CheckIcon);
  const cls = tone === 'warn' ? 'notice warn' : tone === 'danger' ? 'notice err' : 'notice';
  return (
    <div className={cls}>
      <Resolved />
      <div>{children}</div>
    </div>
  );
}

/**
 * A longer explanation, closed until somebody asks for it.
 *
 * Screens carry ONE line of help; anything longer goes in here. Native
 * `<details>`, for the reasons given on `FAQAccordion`. It is block content, so
 * it belongs beside a `<p>` or inside an `InfoNote`, never inside a `<p>` or a
 * `<label>`.
 */
export function LearnMore({ children }: { children: React.ReactNode }) {
  return (
    <details className="learn-more">
      <summary>Learn more</summary>
      <div className="learn-more-body">{children}</div>
    </details>
  );
}

/**
 * A labelled progress bar.
 *
 * `value` is a percentage, clamped here so a caller's bad arithmetic produces a
 * full or empty bar rather than one that overflows its track. The number is
 * always printed beside the label: the bar is an illustration of a figure the
 * reader can also read, never the only way to get it.
 */
export function ProgressRow({ label, value }: { label: React.ReactNode; value: number }) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div>
      <div className="row between">
        <b>{label}</b>
        <span>{pct}%</span>
      </div>
      <div
        className="bar spaced"
        role="meter"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={typeof label === 'string' ? label : 'Progress'}
      >
        <div style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** A bare progress track, for the wizard and the question palette. */
export function ProgressBar({
  value,
  max = 100,
  label,
}: {
  value: number;
  max?: number;
  label: string;
}) {
  const pct = Math.max(0, Math.min(100, Math.round((value / (max || 1)) * 100)));
  return (
    <div
      className="bar"
      role="meter"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-label={label}
    >
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

/**
 * The bar chart on the dashboards — the reference's `chart()`.
 *
 * Deliberately tiny: bars sized as a percentage of the largest value, with the
 * value in each bar's accessible name. It is a CSS chart, not a charting
 * library — adding one for seven bars would be a dependency in the `npm audit`
 * gate and a client bundle, for a drawing that is seven `<div>`s.
 *
 * A chart cannot be the only route to a number, so every bar carries its value
 * as text for assistive technology, and the pages that use it put the same
 * figures in a table or a stat card nearby.
 */
export function BarChart({
  bars,
  caption,
}: {
  bars: { label: string; value: number }[];
  caption?: string | undefined;
}) {
  const max = bars.reduce((best, bar) => Math.max(best, bar.value), 0) || 1;
  return (
    <>
      <div className="chart">
        {bars.map((bar) => (
          <div className="chart-col" key={bar.label}>
            <div
              className="fill"
              style={{ height: `${Math.max(2, (bar.value / max) * 100)}%` }}
              role="img"
              aria-label={`${bar.label}: ${bar.value}`}
            />
            <span>{bar.label}</span>
          </div>
        ))}
      </div>
      {caption ? <p className="small spaced">{caption}</p> : null}
    </>
  );
}

/* ---------------------------------------------------------------------------
 * Forms — `field()`, `select()`, `.upload`, `.toggle`
 * ------------------------------------------------------------------------ */

/**
 * Label over a control, with an optional hint under it — the reference's
 * `field()`.
 *
 * The label WRAPS its control, as the reference does. That is legal and is the
 * shortest route to an accessible name; it is also why a field may hold exactly
 * one control and never a second interactive element (Pass 14's note about the
 * password eye, which is a sibling tied by `htmlFor`, not a child).
 */
export function FormField({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  htmlFor?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <label className="field" htmlFor={htmlFor}>
      {label}
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

/** The two-column form grid the wizard and the settings pages use. */
export function FormGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid g2 spaced">{children}</div>;
}

/**
 * The upload card: an icon, a title, one line of guidance, the file input.
 *
 * It renders the native file input rather than a styled drop zone standing in
 * for one. A custom dropper is a second keyboard interface to build and test,
 * and the reference's own markup shows the platform control — on exam day, "the
 * button everybody recognises" beats "it feels modern" (the same judgement Pass
 * 7 recorded about drag-and-drop answer controls).
 */
export function FileDrop({
  title,
  hint,
  icon: IconComp = UploadIcon,
  children,
}: {
  title: React.ReactNode;
  hint?: React.ReactNode;
  icon?: IconComponent | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className="upload">
      <div>
        <IconComp size={35} />
        <h3>{title}</h3>
        {hint ? <p className="small">{hint}</p> : null}
        {children}
      </div>
    </div>
  );
}

/** The reference's switch. `role="switch"`, so the state is announced. */
export function Toggle({
  on,
  label,
  ...rest
}: { on: boolean; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={on ? 'toggle on' : 'toggle'}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      {...rest}
    />
  );
}

/* ---------------------------------------------------------------------------
 * Wizard — `.step-layout` and `.steps`
 * ------------------------------------------------------------------------ */

/** The two-column wizard frame: the step rail beside the step's own panel. */
export function StepLayout({ children }: { children: React.ReactNode }) {
  return <div className="step-layout">{children}</div>;
}

/**
 * The numbered step rail.
 *
 * `current` is 1-based. Steps before it are marked done and steps after are
 * pending; a completed step carries a tick as well as a colour, so the rail is
 * readable without colour perception.
 *
 * `onSelect` makes a step navigable. Without it the rail is a diagram of where
 * you are — which is what the reference's readiness flow needs and what Pass 14
 * established an informational rail should stay.
 */
export function WizardRail({
  steps,
  current,
  onSelect,
  title,
}: {
  steps: string[];
  current: number;
  onSelect?: ((step: number) => void) | undefined;
  title?: React.ReactNode;
}) {
  return (
    <div className="panel">
      {title ? <h3>{title}</h3> : null}
      <div className={title ? 'steps spaced' : 'steps'}>
        {steps.map((step, index) => {
          const n = index + 1;
          const state = n === current ? 'active' : n < current ? 'complete' : '';
          return (
            <button
              className={`step ${state}`.trim()}
              key={step}
              type="button"
              disabled={!onSelect || n > current}
              aria-current={state === 'active' ? 'step' : undefined}
              onClick={onSelect ? () => onSelect(n) : undefined}
            >
              <span className="circle">{state === 'complete' ? <CheckIcon size={15} /> : n}</span>
              {step}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** "Step n of m" plus its progress bar, inside a wizard's content panel. */
export function WizardProgress({
  current,
  total,
  aside,
}: {
  current: number;
  total: number;
  aside?: React.ReactNode;
}) {
  return (
    <>
      <div className="row between">
        <small>
          Step {current} of {total}
        </small>
        {aside}
      </div>
      <div className="bar spaced">
        <div style={{ width: `${Math.round((current / total) * 100)}%` }} />
      </div>
    </>
  );
}

/* ---------------------------------------------------------------------------
 * FAQ
 * ------------------------------------------------------------------------ */

/**
 * Disclosure list built on native `<details>`.
 *
 * Native because the element already has the keyboard behaviour, the
 * accessible name and the expanded state that a hand-rolled accordion has to
 * reimplement and keep correct.
 */
export function FAQAccordion({ items }: { items: { q: string; a: React.ReactNode }[] }) {
  return (
    <div className="faq">
      {items.map((item) => (
        <details key={item.q}>
          <summary>
            <ChevronRightIcon size={13} />
            {item.q}
          </summary>
          <div className="faq-body">{item.a}</div>
        </details>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Tabs
 * ------------------------------------------------------------------------ */

/** The tab strip: crimson underline on the selected tab. */
export function Tabs({ children }: { children: React.ReactNode }) {
  return (
    <div className="tabs" role="tablist">
      {children}
    </div>
  );
}

/** One tab. A link, because a tab in this portal changes the URL. */
export function TabLink({
  href,
  active,
  children,
  ...rest
}: { href: string; active: boolean; children: React.ReactNode } & LinkExtras) {
  return (
    <Link
      className={active ? 'tab active' : 'tab'}
      href={href}
      role="tab"
      aria-selected={active}
      {...rest}
    >
      {children}
    </Link>
  );
}
