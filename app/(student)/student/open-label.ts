/** Whether, and in what words, a candidate can go into a sitting from here. */
export type WindowState = 'before' | 'open' | 'after';

/** A paper already started can always be gone back to: the server lets a resume in. */
export function canOpen(windowState: WindowState, inProgress: boolean): boolean {
  return inProgress || windowState === 'open';
}

export function openLabel(windowState: WindowState, inProgress: boolean): string {
  if (inProgress) return 'Resume examination';
  if (windowState === 'open') return 'Start readiness checks';
  return windowState === 'before' ? 'Not open yet' : 'Closed';
}
