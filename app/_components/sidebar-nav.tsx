'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { currentSection, isCurrent, type NavSection } from './console-nav';
import { BRAND_TEXT } from './brand';
import { Icon } from './icons';

/**
 * The console sidebar — the prototype's `.sidebar`.
 *
 * WORKSPACE label, the workspace `<select>`, the "<Role> workspace" rail label,
 * the links, and a foot carrying the sign-in preview and the product note. The
 * reference's own markup and its own order.
 *
 * A client component because "which page am I on" needs `usePathname()` and the
 * workspace switcher navigates. The sections themselves are computed on the
 * server from the profile's roles and handed down, so no role data is decided
 * here.
 *
 * ## The switcher is a real control, and it only offers real workspaces
 *
 * The reference's select changes a demo variable between all four roles. Here
 * it lists the consoles THIS user's roles actually reach — one option for most
 * people — and navigating to any of them lands on a route the group guard
 * already allows. It cannot be used to acquire a console: `requireGroup()` and
 * RLS answer that question, and this is navigation (see `console-nav.ts`).
 *
 * `aria-current="page"` is the semantic signal for the active link; the solid
 * crimson ground and the heavier weight are the visual ones. Colour is never
 * the only channel (docs/BUILD-SPEC.md §10) — which is why the active item is
 * also the only one with a filled background, a difference visible with no
 * colour perception at all.
 */
export function SidebarNav({ sections }: { sections: NavSection[] }) {
  const pathname = usePathname();
  const router = useRouter();
  const active = currentSection(sections, pathname);

  return (
    <aside className="sidebar" aria-label="Console sections">
      <div className="workspace-switch">
        <small>WORKSPACE</small>
        <select
          className="role-select"
          aria-label="Workspace"
          value={active?.group ?? ''}
          onChange={(event) => {
            const next = sections.find((section) => section.group === event.target.value);
            if (next) router.push(next.href);
          }}
        >
          {sections.map((section) => (
            <option key={section.group} value={section.group}>
              {section.label}
            </option>
          ))}
        </select>
      </div>

      {active ? (
        <>
          <div className="nav-title">{active.railLabel}</div>
          {active.items.map((item) => {
            const current = isCurrent(item, pathname);
            return (
              <Link
                className={current ? 'nav active' : 'nav'}
                href={item.href}
                key={item.href}
                aria-current={current ? 'page' : undefined}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </>
      ) : null}

      <div className="side-bottom">
        <Link className="nav" href="/login">
          <Icon name="logout" />
          <span>Sign in screen</span>
        </Link>
        <span className="sidebar-note">
          {BRAND_TEXT.product} · {BRAND_TEXT.institution}
        </span>
      </div>
    </aside>
  );
}
