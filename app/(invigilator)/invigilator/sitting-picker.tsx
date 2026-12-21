'use client';

import { usePathname, useRouter } from 'next/navigation';
import type { Sitting } from './_data';

/**
 * The sitting picker — the `<select>` the reference puts in the panel head of
 * its live overview.
 *
 * It navigates: the selected sitting is a query parameter, so every invigilator
 * screen stays a Server Component, a hall can be bookmarked, and a link pasted
 * into a group chat opens the same board for the next person.
 *
 * It offers only what the server handed down, which is only what RLS returned.
 * Choosing a sitting is not a way to reach one.
 */
export function SittingPicker({
  sittings,
  current,
}: {
  sittings: Sitting[];
  current: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();

  if (sittings.length <= 1) return null;

  return (
    <select
      aria-label="Sitting"
      value={current ?? ''}
      onChange={(event) => router.push(`${pathname}?schedule=${event.target.value}`)}
    >
      {sittings.map((sitting) => (
        <option key={sitting.id} value={sitting.id}>
          {sitting.state === 'open' ? '● ' : ''}
          {sitting.examTitle} — {sitting.name}
        </option>
      ))}
    </select>
  );
}
