'use client';

import { useEffect } from 'react';

/** The page that failed to render. Never blank, and always a way to try again. */
export default function ErrorPage({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="shell" style={{ maxWidth: '34rem' }} data-testid="error-page">
      <div className="topbar">
        <h1>This page could not be shown</h1>
      </div>
      <section className="panel">
        <p>
          Something went wrong on our side. If you were sitting an exam, your answers are saved:
          reload to carry on.
        </p>
        <button
          className="btn primary spaced"
          type="button"
          onClick={() => window.location.reload()}
        >
          Reload the page
        </button>
        {error.digest ? <p className="small spaced">Reference: {error.digest}</p> : null}
      </section>
    </main>
  );
}
