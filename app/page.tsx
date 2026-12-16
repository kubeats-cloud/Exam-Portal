import { redirect } from 'next/navigation';
import { getSessionProfile } from '@/lib/auth/session';
import { homeFor } from '@/lib/auth/roles';

/** Entry point: route the user to the console their roles allow. */
export default async function RootPage() {
  const profile = await getSessionProfile();
  if (!profile) redirect('/login');
  redirect(homeFor(profile));
}
