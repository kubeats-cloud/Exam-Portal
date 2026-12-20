import Link from 'next/link';
import type { SessionProfile } from '@/lib/contracts';
import { BrandLockup, initialsOf } from './brand';
import { SignOutButton } from './sign-out-button';
import { homeHrefFor } from './console-nav';
import { BellIcon } from './icons';

/**
 * The application header: the KU · NAAC · Exam360 lockup on the left, and who
 * is signed in on the right.
 *
 * Presentational. It receives an already-authorised profile and renders it; it
 * makes no access decision, exactly as it never did.
 *
 * The NAAC badge, the workspace pill and the user's name/role text are hidden
 * below 52rem by CSS rather than by a prop, so the markup — and therefore the
 * accessibility tree and every test selector — is the same at every width.
 */
export function AppHeader({
  profile,
  workspaceName,
}: {
  profile: SessionProfile;
  /**
   * The organisation whose data is on screen. The reference shows "Demo
   * workspace"; a deployment shows the org's name. It is passed in rather than
   * looked up here because this component does no I/O.
   */
  workspaceName: string;
}) {
  const name = profile.full_name || profile.email;
  const roles = [...new Set(profile.roles.map((role) => role.role_key))];

  /*
    What goes under the name.

    The reference shows a candidate's enrolment number here (KU-24018) and a
    staff member's "<Role> account". `SessionProfile` carries no enrolment
    number — adding one would be a contract and a query change, which this
    presentational pass may not make — so everyone gets the role line, which is
    true and is the same information staff would see. The role is worth showing
    because a user who holds several sees different consoles depending on which
    one the portal put them in, and "examiner" on screen is how they know which
    they are looking at.
  */
  const meta =
    roles.length === 1 && roles[0]
      ? `${roles[0].replace(/_/gu, ' ')} account`
      : roles.join(' · ') || 'No role';

  return (
    <header className="app-header">
      <Link className="brand" href={homeHrefFor(profile)} aria-label="KU Exam360 home">
        <BrandLockup />
      </Link>

      <div className="app-header-spacer" />

      <span className="workspace-pill">{workspaceName}</span>

      {/*
        The bell is the one icon-only control in the portal, so the accessible
        name lives on the button. It is not yet a notification centre — there is
        no such feature — so it is a link to the page that actually carries what
        a user would be notified about, rather than a button that does nothing.
      */}
      <Link className="bell" href={homeHrefFor(profile)} aria-label="Notifications">
        <BellIcon size="1.2rem" />
        <span className="bell-dot" aria-hidden="true" />
      </Link>

      <span className="header-rule" aria-hidden="true" />

      <div className="app-header-user">
        <span className="app-user">
          {/* Initials, not a photograph: the portal holds candidate images
              under a retention policy (Pass 9) and the header is not a place to
              spend one. */}
          <span className="avatar" aria-hidden="true">
            {initialsOf(profile.full_name, profile.email)}
          </span>
          <span className="app-user-text">
            <span className="app-user-name">{name}</span>
            <span className="app-user-meta">{meta}</span>
          </span>
        </span>
        <SignOutButton />
      </div>
    </header>
  );
}
