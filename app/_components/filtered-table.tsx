'use client';

import { useEffect, useRef, useState } from 'react';
import { SearchIcon } from './icons';

/**
 * The search box over a `DataTable`, filtering the rows already on the page.
 *
 * The rows arrive as finished markup from a Server Component, so there is no
 * data here to filter: it reads each row's TEXT and hides the ones that do not
 * match. `hidden` is an attribute React does not manage on these rows, so the
 * filter is re-applied after every render: a refreshed row must not reappear.
 *
 * Cells holding a link or a button are skipped, or "Manage" would match all.
 */
export function FilteredTable({
  placeholder,
  toolbar,
  children,
}: {
  placeholder: string;
  toolbar?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [query, setQuery] = useState('');
  const body = useRef<HTMLDivElement>(null);
  const none = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    let shown = 0;
    for (const row of body.current?.querySelectorAll<HTMLTableRowElement>('tbody > tr') ?? []) {
      const text = [...row.cells]
        .filter((cell) => cell.querySelector('a, button') === null)
        .map((cell) => cell.textContent ?? '')
        .join(' ')
        .toLowerCase();
      row.hidden = !words.every((word) => text.includes(word));
      if (!row.hidden) shown += 1;
    }
    if (none.current) none.current.textContent = shown === 0 ? 'No rows match your search.' : '';
  });

  return (
    <>
      <div className="row between" style={{ marginBottom: 16 }}>
        <div className="search">
          <SearchIcon size={17} />
          <input
            type="search"
            placeholder={placeholder}
            aria-label={placeholder}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        {toolbar}
      </div>
      <div ref={body}>{children}</div>
      <p ref={none} className="muted" role="status" data-testid="table-no-match" />
    </>
  );
}
