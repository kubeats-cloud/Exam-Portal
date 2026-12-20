import type { Metadata, Viewport } from 'next';
import { BRAND_TEXT } from './_components/brand';
import './globals.css';

export const metadata: Metadata = {
  title: {
    default: `${BRAND_TEXT.product} · ${BRAND_TEXT.institution}`,
    template: `%s · ${BRAND_TEXT.product}`,
  },
  description: `${BRAND_TEXT.institution} — server-authoritative online examination platform`,
  robots: { index: false, follow: false },
  icons: { icon: '/assets/brand/ku-flame-logo.svg' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  /*
    Pass 14. The KU red, as the browser's own chrome on a phone — the brand
    reaching the one surface CSS cannot. Light only: there is no dark theme
    (see the header of app/globals.css).
  */
  themeColor: '#b8232f',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      {/* 18px base and generous targets are a Pass 0 commitment, not a Pass 3 retrofit
          (docs/BUILD-SPEC.md §10, accessibility). Pass 14 added the A−/A/A+ control
          in the runner, which rescales the paper by setting --font-base here. */}
      <body>{children}</body>
    </html>
  );
}
