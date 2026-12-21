import type { SessionProfile } from '@/lib/contracts';
import { BrandLockup, BRAND_TEXT, initialsOf } from './brand';
import { NotificationsBell } from './notifications-bell';
import { SignOutButton } from './sign-out-button';
import { homeHrefFor } from './console-nav';
import Link from 'next/link';

/**
 * The application header — the prototype's `.global-header`.
 *
 * Left: the KU · NAAC lockup, a hairline separator, the product name. Right:
 * the workspace chip, the notification bell, a separator, the avatar and who is
 * signed in. That is the reference's own order and its own markup.
 *
 * Presentational. It receives an already-authorised profile and renders it; it
 * makes no access decision, exactly as it never did.
 *
 * The account text and the separators disappear below 52rem through a media
 * query, not a prop, so the markup — and therefore the accessibility tree and
 * every test selector — is the same at every width.
 */
export function AppHeader({
  profile,
  workspaceName,
  notifications = [],
}: {
  profile: SessionProfile;
  /**
   * The organisation whose data is on screen. The reference shows "Demo
   * workspace"; a deployment shows the org's name. It is passed in rather than
   * looked up here because this component does no I/O.
   */
  workspaceName: string;
  /** What the bell opens. Empty is a legitimate answer and says so on screen. */
  notifications?: { icon: 'calendar' | 'shield' | 'alert' | 'mail'; title: string; body: string }[];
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
    <header className="global-header">
      <div className="identity-lockup">
        <Link className="brand-link" href={homeHrefFor(profile)} aria-label="KU Exam360 home">
          <BrandLockup />
        </Link>
        <span className="header-separator" />
        <div className="product-name">
          <b>{BRAND_TEXT.wordmark}</b>
          <small>{BRAND_TEXT.portal}</small>
        </div>
      </div>

      <div className="actions">
        <span className="badge demo-label">{workspaceName}</span>

        <NotificationsBell items={notifications} />

        <div className="header-separator" />

        {/* Initials, not a photograph: the portal holds candidate images under a
            retention policy (Pass 9) and the header is not a place to spend one. */}
        <div className="profile" aria-hidden="true">
          {initialsOf(profile.full_name, profile.email)}
        </div>
        <div className="account">
          <b>{name}</b>
          <div className="small">{meta}</div>
        </div>

        <SignOutButton />
      </div>
    </header>
  );
}
