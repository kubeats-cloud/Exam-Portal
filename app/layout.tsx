import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Exam Portal',
  description: 'Server-authoritative online examination platform',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      {/* 18px base and generous targets are a Pass 0 commitment, not a Pass 3 retrofit
          (docs/BUILD-SPEC.md §10, accessibility). */}
      <body>{children}</body>
    </html>
  );
}
