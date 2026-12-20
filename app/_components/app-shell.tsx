import Link from 'next/link';
import type { SessionProfile } from '@/lib/contracts';
import { AppHeader } from './app-header';
import { SidebarNav } from './sidebar-nav';
import { navSectionsFor, homeHrefFor } from './console-nav';
import { BRAND_TEXT } from './brand';
import { HomeIcon } from './icons';
import { PageHeader } from './kit';

/**
 * The one shell every authenticated page is rendered inside.
 *
 * Header · sidebar · breadcrumb · page header · content · footer. A page
 * composes the component kit (`./kit`) into `children` and styles nothing of
 * its own — that consistency is the whole point of the rebuild, and it is also
 * why `title`, `subtitle` and `actions` are props here rather than markup each
 * page repeats slightly differently.
 *
 * Presentational: it receives an already-authorised profile from the group
 * layout and renders it. It makes no access decisions.
 *
 * `title` still becomes the page's `<h1>` and `denied` still renders the same
 * alert naming the same role, so every selector written against the old
 * `ConsoleShell` in Passes 0–15 still resolves.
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
  children: React.ReactNode;
}) {
  const sections = navSectionsFor(profile);
  const home = homeHrefFor(profile);
  const trail = breadcrumb ?? [];

  return (
    <>
      <AppHeader profile={profile} workspaceName={workspaceName ?? BRAND_TEXT.institution} />

      <div className="console">
        <SidebarNav sections={sections} />

        <main className="console-main">
          <nav className="breadcrumb" aria-label="Breadcrumb">
            <Link href={home}>
              <HomeIcon size="1rem" />
              <span>Workspace</span>
            </Link>
            {trail.map((crumb) => (
              <span className="breadcrumb-step" key={crumb.label}>
                <span className="breadcrumb-sep" aria-hidden="true">
                  ›
                </span>
                {crumb.href ? (
                  <Link href={crumb.href}>{crumb.label}</Link>
                ) : (
                  <span>{crumb.label}</span>
                )}
              </span>
            ))}
            <span className="breadcrumb-step">
              <span className="breadcrumb-sep" aria-hidden="true">
                ›
              </span>
              <span aria-current="page">{pageLabel ?? title}</span>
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

          <footer className="app-footer">
            {BRAND_TEXT.institution} · {BRAND_TEXT.product} · Examination Portal
          </footer>
        </main>
      </div>
    </>
  );
}
