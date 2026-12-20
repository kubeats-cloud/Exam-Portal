import type { SessionProfile } from '@/lib/contracts';
import { AppHeader } from './app-header';
import { SidebarNav } from './sidebar-nav';
import { navSectionsFor } from './console-nav';

/**
 * Shared console chrome. Presentational: it receives an already-authorised
 * profile from the group layout and renders it. It makes no access decisions.
 *
 * Pass 14 gave it the KU frame — branded header, role-derived sidebar, and a
 * page head carrying the flame rule — without changing what it is handed. The
 * `title` still becomes the page's `<h1>`, and `denied` still renders the same
 * alert with the same role, so every selector written against it in Passes 0–13
 * still resolves.
 */
export function ConsoleShell({
  title,
  subtitle,
  actions,
  profile,
  denied,
  children,
}: {
  title: string;
  /** One line under the heading saying what this page is for. */
  subtitle?: string | undefined;
  /** Page-level controls, rendered opposite the heading. */
  actions?: React.ReactNode;
  profile: SessionProfile;
  denied?: string | undefined;
  children: React.ReactNode;
}) {
  const sections = navSectionsFor(profile);

  return (
    <>
      <AppHeader profile={profile} />

      <div className="console">
        <SidebarNav sections={sections} />

        <main className="console-main">
          <div className="page-head">
            <div className="page-head-row">
              <div>
                <h1>{title}</h1>
                {subtitle ? <p>{subtitle}</p> : null}
              </div>
              {actions ? <div className="btn-row">{actions}</div> : null}
            </div>
          </div>

          {denied ? (
            <p className="alert" role="alert">
              Your roles do not grant access to the <code>{denied}</code> console. You were sent
              here instead.
            </p>
          ) : null}

          {children}
        </main>
      </div>
    </>
  );
}
