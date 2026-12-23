import Link from 'next/link';
import { connection } from 'next/server';
import { ExamBrandBar } from './_components/brand';

export const metadata = { title: 'Page not found' };

/**
 * Rendered per request, not prerendered: a static page carries no nonce, so the
 * CSP refuses every script on it.
 */
export default async function NotFound() {
  await connection();

  return (
    <main className="shell" style={{ maxWidth: '34rem' }} data-testid="not-found">
      <ExamBrandBar />
      <div className="topbar">
        <h1>Page not found</h1>
      </div>
      <section className="panel">
        <p>This page does not exist, or your account cannot open it.</p>
        <p className="spaced">
          <Link className="btn primary" href="/">
            Go to my home page
          </Link>
        </p>
      </section>
    </main>
  );
}
