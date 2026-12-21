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

  async function signOut() {
    setPending(true);
    await fetch('/api/v1/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    router.replace('/login');
    router.refresh();
  }

  return (
    <button className="btn outline" type="button" onClick={signOut} disabled={pending}>
      <Icon name="logout" size={17} />
      {pending ? 'Signing out…' : 'Sign out'}
    </button>
  );
}
