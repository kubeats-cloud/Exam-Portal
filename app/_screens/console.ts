import 'server-only';

/**
 * The staff screens are shared between two workspaces.
 *
 * ## Why they are shared rather than duplicated
 *
 * The reference prototype's Administrator menu and its Faculty menu overlap on
 * six screens — Examinations, Question bank, Import questions, Evaluation,
 * Results & analytics, Schedules — and they are the SAME screen in both, not
 * two screens that look alike. In this portal they are also the same data under
 * the same RLS policies: an `org_admin` and an `examiner` reading the question
 * bank get different ROWS, from identical SQL.
 *
 * So each lives once in `app/_screens/` as a Server Component, and the route
 * under `(admin)` and the route under `(examiner)` are three-line files that
 * authorise and render it. A second copy would be a second place for a column
 * to be added, and the first time somebody edited one and not the other, an
 * administrator and a faculty member would disagree about a question bank.
 *
 * `basePath` keeps a screen's own links inside the workspace the user is in:
 * following "Open" from the Administrator console must not silently move them
 * to the Faculty one, because the sidebar would change under them.
 */

export type ConsoleKind = 'admin' | 'examiner';

/** Where this console's routes live. */
export const CONSOLE_BASE: Record<ConsoleKind, string> = {
  admin: '/admin',
  examiner: '/examiner',
};

/** The workspace's own name, as the reference labels it. */
export const CONSOLE_LABEL: Record<ConsoleKind, string> = {
  admin: 'Administrator',
  examiner: 'Faculty',
};

/**
 * Where the DEEP editors live.
 *
 * A top-level list screen exists in both workspaces, because it is a menu item
 * in both of the reference's menus. The editors underneath one — a question
 * bank's contents, an exam version's sections, one marking task, one import
 * draft — exist once, under `(examiner)`, and both workspaces link to them.
 *
 * The reason is the one that governs the whole console split: a workspace is a
 * MENU, and a user following a link out of a menu into an already-scoped editor
 * is not surprised to find the editor's own chrome. Duplicating eleven editors
 * to keep the sidebar identical would be eleven more places for a column to be
 * added to one copy and not the other — which is the failure this module exists
 * to prevent.
 */
export const EDITOR_BASE = '/examiner';

/** The first breadcrumb back to the console's overview. */
export function consoleCrumb(kind: ConsoleKind): { label: string; href: string } {
  return {
    label: kind === 'admin' ? 'Overview' : 'Faculty overview',
    href: CONSOLE_BASE[kind],
  };
}
