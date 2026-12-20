import Link from 'next/link';
import type { SessionProfile } from '@/lib/contracts';
import { BrandMark, NaacBadge, initialsOf } from './brand';
import { SignOutButton } from './sign-out-button';
import { homeHrefFor } from './console-nav';

/**
 * The application header (Pass 14): KU flame mark, the
 * "Examination Portal / KU Exam360" wordmark, the NAAC Grade A+ badge, and who
 * is signed in.
 *
 * Presentational. It receives an already-authorised profile and renders it; it
 * makes no access decision, exactly as `ConsoleShell` never did.
 *
 * The badge and the user's name/role text are hidden below 52rem by CSS rather
 * than by a prop, so the markup — and therefore the accessibility tree and
 * every test selector — is the same at every width.
 */
export function AppHeader({ profile }: { profile: SessionProfile }) {
  const name = profile.full_name || profile.email;
  const roles = [...new Set(profile.roles.map((role) => role.role_key))];

  return (
    <header className="app-header">
      <Link className="brand" href={homeHrefFor(profile)} aria-label="KU Exam360 home">
        <BrandMark />
      </Link>

      <NaacBadge />

      <div className="app-header-spacer" />

      <div className="app-header-user">
        <span className="app-user">
          <span className="avatar" aria-hidden="true">
            {initialsOf(profile.full_name, profile.email)}
          </span>
          <span className="app-user-text">
            <span className="app-user-name">{name}</span>
            {/*
              The role is shown because a user who holds several sees different
              consoles depending on which one the portal put them in, and
              "examiner" on screen is how they know which one they are looking
              at. Scope is not shown here — it is on the page head, where there
              is room for it to be unambiguous.
            */}
            <span className="app-user-meta">{roles.join(' · ') || 'No role'}</span>
          </span>
        </span>
        <SignOutButton />
      </div>
    </header>
  );
}
