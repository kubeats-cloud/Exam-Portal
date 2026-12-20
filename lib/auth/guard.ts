import 'server-only';

import { redirect } from 'next/navigation';
import type { RouteGroup, SessionProfile } from '@/lib/contracts';
import { getSessionProfile } from './session';
import { canEnter, homeFor } from './roles';
import { checkStaffMfa } from './mfa';

/**
 * Server-side gate for a route group. Each app/(group)/layout.tsx calls this, so
 * authorisation is decided before any page in the group renders — components
 * never decide access for themselves.
 */
export async function requireGroup(group: RouteGroup): Promise<SessionProfile> {
  const profile = await getSessionProfile();

  if (!profile) {
    redirect(`/login?redirectTo=${encodeURIComponent(`/${group}`)}`);
  }

  if (profile.status !== 'active') {
    redirect('/no-access?reason=suspended');
  }

  if (!canEnter(profile, group)) {
    // Signed in, wrong role: send them to their own console rather than looping
    // back through /login.
    const home = homeFor(profile);
    redirect(home === `/${group}` ? '/no-access?reason=role' : `${home}?denied=${group}`);
  }

  /**
   * Security pass, F-04. Multi-factor, for the staff consoles only.
   *
   * AFTER the role check on purpose: a candidate who wanders onto /admin should
   * be told they have the wrong role, not asked for a second factor for a
   * console they could never enter. See lib/auth/mfa.ts for the two rules.
   */
  const mfa = await checkStaffMfa(group);
  if (!mfa.ok) redirect(`/no-access?reason=${mfa.reason}`);

  return profile;
}

/** Any signed-in user, no role requirement. */
export async function requireSession(): Promise<SessionProfile> {
  const profile = await getSessionProfile();
  if (!profile) redirect('/login');
  return profile;
}
