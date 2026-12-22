'use client';

import { useState } from 'react';
import { Icon, type IconName } from '@/app/_components/icons';

interface ExportItem {
  href: string;
  label: string;
  icon: IconName;
  testId: string;
  quiet?: boolean;
}

/**
 * Downloads an export, or shows the server's own refusal beside the buttons.
 *
 * The bytes and the filename are the route's; nothing is built here.
 */
export function ExportButtons({ items }: { items: ExportItem[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function download(item: ExportItem) {
    setBusy(item.testId);
    setError(null);
    try {
      const response = await fetch(item.href);
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: unknown };
        setError(
          typeof body.error === 'string' ? body.error : 'That report could not be downloaded.',
        );
        return;
      }
      const name = /filename="([^"]+)"/u.exec(response.headers.get('content-disposition') ?? '');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = name?.[1] ?? `${item.label.toLowerCase()}.csv`;
      document.body.append(link);
      link.click();
      link.remove();
      // Not in the same tick: some browsers start reading the blob after it.
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setError('Connection problem. Try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="btn-row spaced">
        {items.map((item) => (
          <button
            key={item.testId}
            className={item.quiet ? 'btn ghost' : 'btn outline'}
            type="button"
            disabled={busy !== null}
            data-testid={item.testId}
            onClick={() => void download(item)}
          >
            <Icon name={item.icon} size={17} />
            {busy === item.testId ? 'Preparing…' : item.label}
          </button>
        ))}
      </div>
      {error ? (
        <p className="alert" role="alert" data-testid="export-error">
          {error}
        </p>
      ) : null}
    </>
  );
}
