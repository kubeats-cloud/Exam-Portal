'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from './icons';

/**
 * Sign out — the reference's `.btn.outline` in the header's action row.
 *
 * It posts to /api/v1/auth/logout, which ends the session server-side and
 * appends the audit event. No auth logic lives here.
 */

export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setPending(true);
    setFailed(false);
    try {
      const response = await fetch('/api/v1/auth/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      // 401: the session had already ended, which is what was being asked for.
      if (!response.ok && response.status !== 401) throw new Error('logout failed');
    } catch {
      setFailed(true);
      setPending(false);
      return;
    }
    router.replace('/login');
    router.refresh();
  }

  return (
    <button className="btn outline" type="button" onClick={signOut} disabled={pending}>
      <Icon name="logout" size={17} />
      <span role={failed ? 'alert' : undefined}>
        {pending ? 'Signing out…' : failed ? 'Not signed out. Try again' : 'Sign out'}
      </span>
    </button>
  );
}
