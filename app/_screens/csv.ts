import 'server-only';

/**
 * The staff consoles' CSV exports — the prototype's `csv()`, server side.
 *
 * ## Why these are routes and not click handlers
 *
 * The reference builds its files in the browser from its demo arrays. Doing
 * that for real would mean the download is whatever the page's props happened
 * to hold, which drifts from the database the moment anything changes. Each
 * export here re-reads under the signed-in user's own permissions, so a file
 * cannot contain a row the console could not show.
 *
 * ## Where the writer lives now
 *
 * In `lib/services/exports/csv.ts`, re-exported here. The per-sitting exports
 * (§E #10) are `app/api/v1/…` routes and needed the same writer; a second copy
 * of the quoting rule is how two exports come to disagree about a title with a
 * comma in it. Every call site that imported it from here still works.
 */
export { csvResponse, csvText } from '@/lib/services/exports/csv';
