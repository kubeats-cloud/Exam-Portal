import Link from 'next/link';
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  type IconProps,
  SearchIcon,
  UploadIcon,
} from './icons';

/**
 * The KU Exam360 component kit.
 *
 * ## Why one file
 *
 * Every page in the portal is built from these and adds no styling of its own.
 * Keeping them together is what makes that checkable: a reviewer can read the
 * whole visual vocabulary in one sitting, and a page reaching for a bespoke
 * `<div className="my-special-card">` is visible as an outlier rather than
 * hiding among its neighbours. The "AI/basic" look the rebuild replaces came
 * from each page styling itself.
 *
 * ## What is NOT here
 *
 * Anything that makes a decision. These are presentational components: they
 * take values and render them. No session, no fetch, no access check, no
 * `lib/engine` import. Several are Server Components by default, which is only
 * possible because none of them holds state.
 */

/* ---------------------------------------------------------------------------
 * Page furniture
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
      <div className="page-head-row">
        <div className="page-head-text">
          <h1>{title}</h1>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {actions ? <div className="page-head-actions">{actions}</div> : null}
      </div>
    </div>
  );
}

/**
 * A white card: 16px radius, hairline border, the reference's shadow.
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
  title?: string | undefined;
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string | undefined;
} & React.HTMLAttributes<HTMLElement>) {
  return (
    <section className={className ? `card ${className}` : 'card'} {...rest}>
      {title || aside ? (
        <div className="card-head">
          {title ? <h2>{title}</h2> : <span />}
          {aside ? <div className="card-head-aside">{aside}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Equal-width card row. `cols` caps it; it collapses on narrow viewports. */
export function CardGrid({ cols = 2, children }: { cols?: 2 | 3 | 4; children: React.ReactNode }) {
  return (
    <div className="card-grid" data-cols={cols}>
      {children}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Stat cards
 * ------------------------------------------------------------------------ */

export type Tone = 'accent' | 'ok' | 'warn' | 'danger' | 'info' | 'purple' | 'neutral';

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
  icon: Icon,
  ...rest
}: {
  label: string;
  value: React.ReactNode;
  caption?: string | undefined;
  tone?: Tone;
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="stat-card" data-tone={tone} {...rest}>
      <div className="stat-card-top">
        <span className="stat-label">{label}</span>
        {Icon ? (
          <span className="stat-icon" aria-hidden="true">
            <Icon size="1.05rem" />
          </span>
        ) : null}
      </div>
      <div className="stat-value">{value}</div>
      {caption ? <p className="stat-caption">{caption}</p> : null}
    </div>
  );
}

/** The four-across row the dashboards open with. */
export function StatRow({ children }: { children: React.ReactNode }) {
  return <div className="stat-row">{children}</div>;
}

/* ---------------------------------------------------------------------------
 * Status badge
 * ------------------------------------------------------------------------ */

export type BadgeVariant = 'success' | 'warning' | 'danger' | 'neutral' | 'info';

/**
 * A status chip.
 *
 * Tinted ground plus darker text, both from the `--chip-*` token pairs, every
 * pair measured at AA. `dot` adds a filled circle before the label so the
 * variants differ by more than hue — the same rule the runner's palette follows
 * (§10): a chip is never distinguished by colour alone where the word in it
 * might be read quickly.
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
    <span className="chip" data-variant={variant} data-dot={dot ? 'true' : undefined} {...rest}>
      {children}
    </span>
  );
}

/** A neutral meta tag — "30 questions", "Remote", "Semester V". */
export function MetaTag({ children }: { children: React.ReactNode }) {
  return <span className="meta-tag">{children}</span>;
}

/* ---------------------------------------------------------------------------
 * Buttons
 * ------------------------------------------------------------------------ */

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

type ButtonOwnProps = {
  variant?: ButtonVariant;
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  size?: 'md' | 'sm';
};

function buttonClass(variant: ButtonVariant, size: 'md' | 'sm'): string {
  return ['btn', `btn-${variant}`, size === 'sm' ? 'btn-small' : ''].filter(Boolean).join(' ');
}

/**
 * Solid red (primary) or white-with-border (secondary), both with an optional
 * leading icon.
 *
 * It renders a real `<button>`; `ButtonLink` below is the same thing shaped as
 * a link. They are deliberately two components rather than one with an `as`
 * prop, because a control that navigates and a control that acts are different
 * things to a keyboard and a screen reader, and choosing between them should be
 * a decision at the call site.
 */
export function Button({
  variant = 'primary',
  icon: Icon,
  size = 'md',
  className,
  children,
  ...rest
}: ButtonOwnProps & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const cls = buttonClass(variant, size);
  return (
    <button className={className ? `${cls} ${className}` : cls} type="button" {...rest}>
      {Icon ? <Icon /> : null}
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
  icon: Icon,
  size = 'md',
  className,
  children,
  href,
  ...rest
}: ButtonOwnProps & { href: string; children: React.ReactNode; className?: string | undefined } & LinkExtras) {
  const cls = buttonClass(variant, size);
  return (
    <Link className={className ? `${cls} ${className}` : cls} href={href} {...rest}>
      {Icon ? <Icon /> : null}
      {children}
    </Link>
  );
}

/** The quiet icon+label link the reference uses in a table's action column. */
export function ActionLink({
  href,
  icon: Icon,
  children,
  ...rest
}: {
  href: string;
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  children: React.ReactNode;
} & LinkExtras) {
  return (
    <Link className="action-link" href={href} {...rest}>
      {Icon ? <Icon /> : null}
      {children}
    </Link>
  );
}

/* ---------------------------------------------------------------------------
 * Data table
 * ------------------------------------------------------------------------ */

/**
 * The card-wrapped table nearly every list page uses.
 *
 * `search` is a presentational input only — it renders the reference's search
 * box. Wiring it to a filter is each page's business and most pages have no
 * such endpoint, so it is opt-in and does nothing by itself.
 *
 * The table scrolls inside its own container rather than widening the page: a
 * result sheet with eight columns must not make the whole console scroll
 * sideways.
 */
export function DataTable({
  title,
  aside,
  search,
  head,
  children,
  empty,
  ...rest
}: {
  title?: string | undefined;
  aside?: React.ReactNode;
  /** Placeholder text; omit for no search box. */
  search?: string | undefined;
  head: React.ReactNode[];
  children: React.ReactNode;
  /** Shown instead of the table when there are no rows. */
  empty?: React.ReactNode;
} & React.HTMLAttributes<HTMLElement>) {
  const hasRows = Array.isArray(children) ? children.length > 0 : Boolean(children);

  return (
    <Card title={title} aside={aside} {...rest}>
      {search ? (
        <div className="table-search">
          <SearchIcon size="1.05rem" />
          <input type="search" placeholder={search} aria-label={search} />
        </div>
      ) : null}

      {hasRows ? (
        <div className="table-scroll table-scroll-plain">
          <table className="data-table">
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
      ) : (
        <p className="empty-note">{empty ?? 'Nothing to show yet.'}</p>
      )}
    </Card>
  );
}

/** A table cell's two-line form: a bold primary over a muted secondary. */
export function CellStack({ primary, secondary }: { primary: React.ReactNode; secondary?: React.ReactNode }) {
  return (
    <span className="cell-stack">
      <span className="cell-primary">{primary}</span>
      {secondary ? <span className="cell-secondary">{secondary}</span> : null}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * Hero
 * ------------------------------------------------------------------------ */

/**
 * The red gradient banner: gold underline accent, eyebrow, big title, a meta
 * pill row and call-to-action buttons.
 *
 * `media` is an optional decorative image blended into the right-hand side. It
 * sits UNDER a red wash whose opacity is fixed in the stylesheet, which is what
 * keeps the white text above AA no matter which photograph is dropped in — the
 * banner must not stop being readable because someone swapped the picture.
 */
export function Hero({
  eyebrow,
  title,
  meta,
  actions,
  media,
  children,
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  /** The row of date/time/mode items under the title. */
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  media?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="hero">
      {media}
      <div className="hero-body">
        <span className="hero-accent" aria-hidden="true" />
        {eyebrow ? <span className="hero-eyebrow">{eyebrow}</span> : null}
        <h2 className="hero-title">{title}</h2>
        {meta ? <div className="hero-meta">{meta}</div> : null}
        {children}
        {actions ? <div className="hero-actions">{actions}</div> : null}
      </div>
    </section>
  );
}

/** One item in a Hero's meta row. */
export function HeroMeta({
  icon: Icon,
  children,
}: {
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  children: React.ReactNode;
}) {
  return (
    <span className="hero-meta-item">
      {Icon ? <Icon /> : null}
      {children}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * Notes, progress, charts
 * ------------------------------------------------------------------------ */

/**
 * The muted rounded box carrying a caveat or a limitation.
 *
 * `tone="warn"` is the amber version the reference uses for a policy preview.
 * This is where the portal states what a control does NOT do — a habit the
 * codebase has held since Pass 6, and it needs somewhere to live on screen.
 */
export function InfoNote({
  tone = 'neutral',
  icon: Icon,
  children,
}: {
  tone?: 'neutral' | 'warn' | 'ok' | 'danger';
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  children: React.ReactNode;
}) {
  const Resolved = Icon ?? (tone === 'warn' ? AlertIcon : tone === 'ok' ? CheckIcon : undefined);
  return (
    <div className="info-note" data-tone={tone}>
      {Resolved ? (
        <span className="info-note-icon" aria-hidden="true">
          <Resolved size="1.05rem" />
        </span>
      ) : null}
      <div>{children}</div>
    </div>
  );
}

/**
 * A labelled gold progress bar.
 *
 * `value` is a percentage, clamped here so a caller's bad arithmetic produces a
 * full or empty bar rather than one that overflows its track. The number is
 * always printed beside the label: the bar is an illustration of a figure the
 * reader can also read, never the only way to get it.
 */
export function ProgressRow({ label, value }: { label: string; value: number }) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="progress-row">
      <div className="progress-row-head">
        <span>{label}</span>
        <strong>{pct}%</strong>
      </div>
      <div
        className="progress-bar"
        role="meter"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/**
 * The gold bar chart on the dashboards.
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
    <div className="bar-chart">
      <ul className="bar-chart-plot">
        {bars.map((bar) => (
          <li key={bar.label}>
            <span
              className="bar"
              style={{ height: `${Math.max(2, (bar.value / max) * 100)}%` }}
              role="img"
              aria-label={`${bar.label}: ${bar.value}`}
            />
            <span className="bar-label">{bar.label}</span>
          </li>
        ))}
      </ul>
      {caption ? <p className="bar-chart-caption">{caption}</p> : null}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Forms
 * ------------------------------------------------------------------------ */

/** Label over a control, with an optional hint under it. */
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
    <div className="form-field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <p className="field-hint">{hint}</p> : null}
    </div>
  );
}

/** The two-column form grid the wizard and the settings pages use. */
export function FormGrid({ children }: { children: React.ReactNode }) {
  return <div className="form-grid">{children}</div>;
}

/**
 * The upload card: cloud icon, a title, one line of guidance, the file input.
 *
 * It renders the native file input rather than a styled drop zone standing in
 * for one. A custom dropper is a second keyboard interface to build and test,
 * and the reference's own screenshot shows the platform control — on exam day,
 * "the button everybody recognises" beats "it feels modern" (the same judgement
 * Pass 7 recorded about drag-and-drop answer controls).
 */
export function FileDrop({
  title,
  hint,
  icon: Icon = UploadIcon,
  children,
}: {
  title: string;
  hint?: React.ReactNode;
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className="file-drop">
      <span className="file-drop-icon" aria-hidden="true">
        <Icon size="1.75rem" />
      </span>
      <p className="file-drop-title">{title}</p>
      {hint ? <p className="file-drop-hint">{hint}</p> : null}
      <div className="file-drop-controls">{children}</div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Wizard
 * ------------------------------------------------------------------------ */

/**
 * The left-hand numbered step rail, "Step n of m" and its progress bar.
 *
 * `current` is 1-based. Steps before it are marked done and steps after are
 * pending; both states carry a glyph as well as a colour, so the rail is
 * readable without colour perception.
 */
export function WizardRail({
  steps,
  current,
}: {
  steps: string[];
  current: number;
}) {
  return (
    <ol className="wizard-rail">
      {steps.map((step, index) => {
        const n = index + 1;
        const state = n === current ? 'current' : n < current ? 'done' : 'todo';
        return (
          <li key={step} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="wizard-num" aria-hidden="true">
              {state === 'done' ? <CheckIcon size="0.85rem" /> : n}
            </span>
            <span className="wizard-step-label">{step}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** The header inside a wizard's content card: "Step n of m" plus a progress bar. */
export function WizardProgress({
  current,
  total,
  aside,
}: {
  current: number;
  total: number;
  aside?: React.ReactNode;
}) {
  const pct = Math.round((current / total) * 100);
  return (
    <div className="wizard-progress">
      <div className="wizard-progress-head">
        <span>
          Step {current} of {total}
        </span>
        {aside}
      </div>
      <div
        className="progress-bar"
        role="meter"
        aria-valuenow={current}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-label={`Step ${current} of ${total}`}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
    </div>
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
            <ChevronRightIcon size="0.9rem" />
            {item.q}
          </summary>
          <div className="faq-body">{item.a}</div>
        </details>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Misc
 * ------------------------------------------------------------------------ */

/** A right-hand rail item: tinted icon, title, one line, optional timestamp. */
export function RailItem({
  icon: Icon = AlertIcon,
  tone = 'warn',
  title,
  detail,
  time,
  children,
}: {
  icon?: ((props: IconProps) => React.JSX.Element) | undefined;
  tone?: Tone;
  title: React.ReactNode;
  detail?: React.ReactNode;
  time?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="rail-item">
      <span className="rail-icon" data-tone={tone} aria-hidden="true">
        <Icon size="1rem" />
      </span>
      <div className="rail-body">
        <div className="rail-head">
          <strong>{title}</strong>
          {time ? <span className="rail-time">{time}</span> : null}
        </div>
        {detail ? <p>{detail}</p> : null}
        {children}
      </div>
    </div>
  );
}

/** The tab strip: red underline on the selected tab. */
export function Tabs({ children }: { children: React.ReactNode }) {
  return (
    <div className="tabs" role="tablist">
      {children}
    </div>
  );
}
