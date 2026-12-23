import { formatRemaining, type IntegrityEventType } from '@/lib/engine';
import { plural } from '@/app/_components/result-format';

/** Wording and small sums shared by the invigilator's pages and the live board. */

/** A paper that is in, whether or not a person still has to mark it. */
export function isSubmitted(status: string): boolean {
  return status === 'SUBMITTED' || status === 'AUTO_SUBMITTED' || status === 'NEEDS_MANUAL';
}

export function submittedCount(rows: readonly { status: string }[]): number {
  return rows.filter((row) => isSubmitted(row.status)).length;
}

/** The board carries SECONDS; the engine's formatter takes milliseconds. */
export function timeLeft(remainingSec: number): string {
  return formatRemaining(remainingSec * 1000);
}

/** Whole minutes from 1 to `max`, or null when the box holds anything else. */
export function wholeMinutes(raw: string, max: number): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const minutes = Number(raw);
  return minutes >= 1 && minutes <= max ? minutes : null;
}

/** "every 5 minutes", "every minute", "every 30 seconds". */
export function everyInterval(seconds: number): string {
  if (seconds < 60) return `every ${plural(seconds, 'second')}`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
}

/** Typed by the engine's own list, so a new event without a label does not compile. */
const EVENT_LABEL: Record<IntegrityEventType, string> = {
  visibility_hidden: 'Left the examination window',
  window_blur: 'Window focus lost',
  fullscreen_exit: 'Exited full screen',
  fullscreen_entered: 'Entered full screen',
  copy_blocked: 'Copy blocked',
  paste_blocked: 'Paste blocked',
  context_menu_blocked: 'Right-click menu blocked',
  session_claimed: 'Exam opened on a device',
  session_superseded: 'Exam moved to another device',
  auto_suspended: 'Attempt suspended',
  attempt_paused: 'Attempt paused',
  attempt_resumed: 'Attempt resumed',
  attempt_extended: 'Time extended',
  attempt_reopened: 'Attempt reopened',
  login_locked: 'Sign-in locked',
  login_unlocked: 'Sign-in unlocked',
  identity_consent: 'Agreed to the camera check',
  identity_declined: 'Declined the camera check',
  identity_captured: 'Identity photograph taken',
  identity_verified: 'Identity confirmed',
  identity_rejected: 'Identity rejected',
  identity_bypassed: 'Identity check waived',
  proctor_snapshot: 'Photograph taken',
  captures_purged: 'Photographs deleted',
};

export function eventLabel(type: string): string {
  const known = (EVENT_LABEL as Record<string, string>)[type];
  if (known) return known;
  const words = type.replace(/_/gu, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
