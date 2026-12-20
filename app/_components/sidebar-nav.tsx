'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { isCurrent, type NavSection } from './console-nav';

/**
 * The console sidebar (Pass 14).
 *
 * A client component only because "which page am I on" needs `usePathname()`.
 * The sections themselves are computed on the server from the profile's roles
 * and handed down, so no role data is decided here.
 *
 * `aria-current="page"` is the semantic signal; the red ground, the left bar and
 * the heavier weight are the visual ones. Colour is never the only channel
 * (docs/BUILD-SPEC.md §10).
 */
export function SidebarNav({ sections }: { sections: NavSection[] }) {
  const pathname = usePathname();

  return (
    <nav className="sidebar" aria-label="Console sections">
      {sections.map((section) => (
        <div key={section.label}>
          <p className="sidebar-label">{section.label}</p>
          <ul className="sidebar-nav">
            {section.items.map((item) => {
              const current = isCurrent(item, pathname);
              return (
                <li key={item.href}>
                  <Link
                    className="sidebar-link"
                    href={item.href}
                    aria-current={current ? 'page' : undefined}
                  >
                    <span className="sidebar-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
