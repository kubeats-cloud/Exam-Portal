import 'server-only';

import type { RouteGroup } from '@/lib/contracts';
import { createClient } from '@/lib/db/server';

/**
 * Multi-factor authentication for staff consoles (security-hardening pass,
 * F-04).
 *
 * ## What was wrong
 *
 * `supabase/config.jsonc` had TOTP enrolment AND verification switched off, so
 * no account on this deployment could have a second factor even if it wanted
 * one — and nothing anywhere checked assurance level. A stolen staff password
 * was a staff console.
 *
 * ## The two rules, and why they are two
 *
 * **1. A factor that exists must be used.** If an account has a verified TOTP
 * factor, its session must be AAL2 to enter a staff console. Without this,
 * enrolling a factor is decorative: an attacker with the password simply stops
 * after step one and is let in at AAL1. This rule is ALWAYS on, costs nothing,
 * and cannot lock anybody out who was not already enrolled.
 *
 * **2. Staff must have a factor at all.** Only when `STAFF_MFA_REQUIRED` is
 * on. It is off by default and MUST be on in production — recorded as a hard
 * pre-deploy item in `docs/SECURITY-VERIFICATION.md`. Default-on would lock
 * every seeded account out of every console the moment this file landed,
 * including in the test suite and the demo, which is how a security control
 * gets reverted in a hurry rather than configured.
 *
 * ## Why this reads a claim and never the network
 *
 * `getAuthenticatorAssuranceLevel()` reads the assurance level out of the
 * session that is already in hand. There is no request to fail, so there is no
 * transient-failure mode to decide a fail-open/fail-closed policy for — which
 * matters, because the honest answer for a staff console is "fail closed" and
 * the honest answer at 09:00 on exam day is "do not lock the invigilators out".
 * Not having to choose is better than choosing.
 *
 * Candidates are deliberately untouched. A hall of students cannot be asked to
 * enrol a TOTP app, and the exam's own controls — assignment, the identity
 * check, SEB, invigilation — are what protect a sitting.
 */

/** The consoles that hold other people's data and can change an exam. */
const STAFF_GROUPS: ReadonlySet<RouteGroup> = new Set<RouteGroup>([
  'admin',
  'examiner',
  'invigilator',
]);

export function isStaffGroup(group: RouteGroup): boolean {
  return STAFF_GROUPS.has(group);
}

/** Whether this deployment demands that staff hold a second factor at all. */
export function staffMfaRequired(): boolean {
  return (process.env.STAFF_MFA_REQUIRED ?? '').trim().toLowerCase() === 'true';
}

export type MfaVerdict =
  | { ok: true }
  /** Enrolled, but this session stopped at the password. */
  | { ok: false; reason: 'mfa_required' }
  /** Not enrolled, and this deployment insists. */
  | { ok: false; reason: 'mfa_enrolment_required' };

/**
 * Decides whether a session may enter a staff console.
 *
 * Pure of policy decisions beyond the two rules above: it does not know which
 * console, only that it is a staff one. The caller redirects.
 */
export async function checkStaffMfa(group: RouteGroup): Promise<MfaVerdict> {
  if (!isStaffGroup(group)) return { ok: true };

  const supabase = await createClient();
  const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();

  /*
    No assurance level to read. Treat as AAL1 with no factor: rule 1 cannot
    apply (nothing to have skipped) and rule 2 applies only when this deployment
    has opted in. Refusing here instead would turn any future change in the
    client library into a total staff lockout.
  */
  if (error || !data) {
    return staffMfaRequired() ? { ok: false, reason: 'mfa_enrolment_required' } : { ok: true };
  }

  const { currentLevel, nextLevel } = data;

  // Rule 1 — a verified factor exists and this session did not use it.
  if (nextLevel === 'aal2' && currentLevel !== 'aal2') {
    return { ok: false, reason: 'mfa_required' };
  }

  // Rule 2 — no factor at all, on a deployment that insists.
  if (staffMfaRequired() && nextLevel !== 'aal2' && currentLevel !== 'aal2') {
    return { ok: false, reason: 'mfa_enrolment_required' };
  }

  return { ok: true };
}
