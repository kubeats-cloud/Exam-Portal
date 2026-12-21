import Link from 'next/link';
import type { SessionProfile } from '@/lib/contracts';
import { AppHeader } from './app-header';
import { SidebarNav } from './sidebar-nav';
import { navSectionsFor, homeHrefFor } from './console-nav';
import { BRAND_TEXT } from './brand';
import { Icon } from './icons';
import { PageHeader } from './kit';

/**
 * The one shell every authenticated page is rendered inside — the prototype's
 * `render()`.
 *
 * `.app` is a two-row, two-column grid: the header spans both columns, the
 * sidebar is the left column of the second row, `.main > .content` the right.
 * Inside the content: breadcrumb, page head, the page, the footer note. That is
 * the reference's structure exactly, which is why the header has to be a child
 * of `.app` rather than a sibling above it.
 *
 * A page composes the component kit (`./kit`) into `children` and styles
 * nothing of its own — that consistency is the whole point of the rebuild, and
 * it is also why `title`, `subtitle` and `actions` are props here rather than
 * markup each page repeats slightly differently.
 *
 * Presentational: it receives an already-authorised profile from the group
 * layout and renders it. It makes no access decisions.
 *
 * `title` still becomes the page's `<h1>` and `denied` still renders the same
 * alert naming the same role, so every selector written against the shell in
 * Passes 0–15 still resolves.
 */
export function AppShell({
  title,
  subtitle,
  actions,
  profile,
  denied,
  workspaceName,
  breadcrumb,
  pageLabel,
  notifications,
  children,
}: {
  title: string;
  /** One line under the heading saying what this page is for. */
  subtitle?: string | undefined;
  /** Page-level controls, rendered opposite the heading. */
  actions?: React.ReactNode;
  profile: SessionProfile;
  denied?: string | undefined;
  /**
   * The organisation whose data is on screen. Pages that already load the org
   * (the admin overview) pass its name; everywhere else this falls back to the
   * institution rather than running a query of its own — this pass does not add
   * data reads.
   */
  workspaceName?: string | undefined;
  /**
   * Trail between "Workspace" and the page. Omit on a top-level page: the
   * title is then the last crumb, which is what the reference shows.
   */
  breadcrumb?: { label: string; href?: string }[] | undefined;
  /**
   * The last crumb, when the title is not a good name for the page.
   *
   * A dashboard headed "Welcome, Sita!" is still "Dashboard" in a breadcrumb —
   * a trail is a map, and a greeting is not a place.
   */
  pageLabel?: string | undefined;
  /** What the header bell opens. The layout passes what it already loaded. */
  notifications?:
    | { icon: 'calendar' | 'shield' | 'alert' | 'mail'; title: string; body: string }[]
    | undefined;
  children: React.ReactNode;
}) {
  const sections = navSectionsFor(profile);
  const home = homeHrefFor(profile);
  const trail = breadcrumb ?? [];

  /*
    The reference widens the rail for the Administrator, whose menu has the
    longest labels in the portal ("Schedules & batches", "Results & analytics").
    It is a layout fact about that one workspace, so it rides on the shell's
    root exactly as `.admin-workspace` does there.
  */
  const isAdmin = sections[0]?.group === 'admin';

  return (
    <div className={isAdmin ? 'app admin-workspace' : 'app'}>
      <AppHeader
        profile={profile}
        workspaceName={workspaceName ?? BRAND_TEXT.institution}
        notifications={notifications ?? []}
      />

      <SidebarNav sections={sections} />

      <main className="main">
        <div className="content">
          <nav className="breadcrumb" aria-label="Breadcrumb">
            <Icon name="home" size={15} />{' '}
            <Link href={home}>
              <span>Workspace</span>
            </Link>
            {trail.map((crumb) => (
              <span className="breadcrumb-step" key={crumb.label}>
                <Icon name="chev" size={13} />
                {crumb.href ? (
                  <Link href={crumb.href}>{crumb.label}</Link>
                ) : (
                  <span>{crumb.label}</span>
                )}
              </span>
            ))}
            <span className="breadcrumb-step">
              <Icon name="chev" size={13} />
              <b aria-current="page">{pageLabel ?? title}</b>
            </span>
          </nav>

          <PageHeader title={title} subtitle={subtitle} actions={actions} />

          {denied ? (
            <p className="alert" role="alert">
              Your roles do not grant access to the <code>{denied}</code> console. You were sent
              here instead.
            </p>
          ) : null}

          {children}

          <div className="footer-note">
            {BRAND_TEXT.institution} · {BRAND_TEXT.product} · {BRAND_TEXT.portal}
          </div>
        </div>
      </main>
    </div>
  );
}
