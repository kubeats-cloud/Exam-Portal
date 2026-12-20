'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { currentSection, isCurrent, type NavIcon, type NavSection } from './console-nav';
import { BRAND_TEXT } from './brand';
import {
  BookIcon,
  CalendarIcon,
  ChartIcon,
  FileTextIcon,
  HomeIcon,
  IdCardIcon,
  type IconProps,
  LockIcon,
  LoginIcon,
  MonitorIcon,
  PencilIcon,
  ShieldIcon,
  UploadIcon,
  UsersIcon,
} from './icons';

/**
 * The console sidebar.
 *
 * A client component only because "which page am I on" needs `usePathname()`.
 * The sections themselves are computed on the server from the profile's roles
 * and handed down, so no role data is decided here.
 *
 * `aria-current="page"` is the semantic signal; the solid red ground and the
 * heavier weight are the visual ones. Colour is never the only channel
 * (docs/BUILD-SPEC.md §10) — which is why the active item is also the only one
 * with a filled background, a difference visible with no colour perception at
 * all.
 */

const ICONS: Record<NavIcon, (props: IconProps) => React.JSX.Element> = {
  home: HomeIcon,
  file: FileTextIcon,
  calendar: CalendarIcon,
  chart: ChartIcon,
  book: BookIcon,
  upload: UploadIcon,
  pencil: PencilIcon,
  monitor: MonitorIcon,
  lock: LockIcon,
  users: UsersIcon,
  shield: ShieldIcon,
  id: IdCardIcon,
};

export function SidebarNav({ sections }: { sections: NavSection[] }) {
  const pathname = usePathname();
  const active = currentSection(sections, pathname);
  const others = sections.filter((section) => section.group !== active?.group);

  return (
    <nav className="sidebar" aria-label="Console sections">
      <p className="sidebar-label">Workspace</p>

      {/*
        The switcher box. For the common case — one role, one console — it is
        exactly what the reference shows: a bordered box naming where you are.
        A user who genuinely holds several roles gets the other consoles listed
        under it, because the alternative is a box that looks like a control and
        is not one. Both shapes are links to routes the guard already allows.
      */}
      <div className="workspace-switch">
        <span className="workspace-current">{active?.label ?? 'Portal'}</span>
        {others.length > 0 ? (
          <ul className="workspace-others">
            {others.map((section) => (
              <li key={section.group}>
                <Link href={section.href}>Switch to {section.label}</Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {active ? (
        <>
          <p className="sidebar-label">{active.railLabel}</p>
          <ul className="sidebar-nav">
            {active.items.map((item) => {
              const current = isCurrent(item, pathname);
              const Icon = ICONS[item.icon];
              return (
                <li key={item.href}>
                  <Link
                    className="sidebar-link"
                    href={item.href}
                    aria-current={current ? 'page' : undefined}
                  >
                    <span className="sidebar-icon">
                      <Icon />
                    </span>
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}

      <div className="sidebar-foot">
        <Link className="sidebar-link sidebar-link-quiet" href="/login">
          <span className="sidebar-icon">
            <LoginIcon />
          </span>
          Login preview
        </Link>
        <p className="sidebar-caption">
          {BRAND_TEXT.product} · {BRAND_TEXT.institution}
        </p>
      </div>
    </nav>
  );
}
