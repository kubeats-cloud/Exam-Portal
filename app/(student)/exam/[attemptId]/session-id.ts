/**
 * The exam session id (docs/BUILD-SPEC.md §13: "single active exam session per
 * student").
 *
 * One id per TAB per attempt, held in `sessionStorage`:
 *
 *   * a RELOAD keeps it, because reloading is something candidates do and must
 *     cost nothing;
 *   * a NEW TAB, a new window, a second device or a second sign-in gets a new
 *     one, claims the attempt, and the older session stops being able to save.
 *
 * `sessionStorage` is per-tab by definition, which is exactly the granularity
 * wanted — `localStorage` would be shared between two tabs of the same browser
 * and would miss the most ordinary way a candidate ends up with two live copies
 * of their paper open.
 *
 * The id is opaque to the server: it only has to be comparable and unguessable.
 */

const KEY = (attemptId: string) => `exam-session:${attemptId}`;

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // A browser without randomUUID still gets something unguessable enough to
  // distinguish two tabs; it is an identifier, not a secret.
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e12).toString(36)}`;
}

/**
 * This tab's id for this attempt, creating one on first call.
 *
 * Storage can throw outright (a locked-down browser, a private window with site
 * data blocked). A session id that only lives in memory still does its job for
 * the life of the tab — the candidate just claims a new one if they reload —
 * so the fallback is to return a fresh id rather than to fail.
 */
export function examSessionId(attemptId: string): string {
  if (typeof window === 'undefined') return '';

  try {
    const existing = window.sessionStorage.getItem(KEY(attemptId));
    if (existing && existing.length >= 8) return existing;

    const created = randomId();
    window.sessionStorage.setItem(KEY(attemptId), created);
    return created;
  } catch {
    return randomId();
  }
}

/** Forgets this tab's id — used after a submit, so a reopen claims a fresh one. */
export function clearExamSessionId(attemptId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(KEY(attemptId));
  } catch {
    // Nothing to clean up if storage was never available.
  }
}
