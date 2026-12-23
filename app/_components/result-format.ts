/**
 * Formatting helpers for results, shared by server and client components.
 *
 * Deliberately a plain module with no `'use client'` directive. These are
 * imported by Server Components (the portal pages) and by Client Components
 * (the receipt) alike, and a function exported from a `'use client'` module
 * cannot be CALLED from the server — Next treats it as a reference to a client
 * export and throws "Attempted to call inZone() from the server". Keeping the
 * pure helpers here and the components next door is what makes both work.
 */

/** Marks as a candidate reads them: 37 rather than 37.000. */
export function formatMarks(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/** "1 question", "2 questions". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Renders a UTC instant in the exam's own zone, which is why one is stored. */
export function inZone(iso: string | null, timeZone: string): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

/** A score as a percentage, to one decimal. Null when there is nothing to divide by. */
export function percentOf(total: number | null, maxTotal: number): number | null {
  if (total === null || !Number.isFinite(maxTotal) || maxTotal <= 0) return null;
  return Math.round((total / maxTotal) * 1000) / 10;
}
