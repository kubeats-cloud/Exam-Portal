import type { SessionProfile } from '@/lib/contracts';
import { SignOutButton } from './sign-out-button';

/**
 * Shared console chrome. Presentational: it receives an already-authorised
 * profile from the group layout and renders it. It makes no access decisions.
 */
export function ConsoleShell({
  title,
  profile,
  denied,
  children,
}: {
  title: string;
  profile: SessionProfile;
  denied?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <main className="shell">
      <div className="topbar">
        <div>
          <h1>{title}</h1>
          <p className="muted">
            {profile.full_name || profile.email} · {profile.email}
          </p>
        </div>
        <div>
          <div style={{ marginBottom: '0.5rem' }}>
            {profile.roles.map((role) => (
              <span className="pill" key={`${role.role_key}:${role.scope_id ?? 'global'}`}>
                {role.role_key}
                <span className="muted"> · {role.scope_type}</span>
              </span>
            ))}
          </div>
          <SignOutButton />
        </div>
      </div>

      {denied ? (
        <p className="alert" role="alert">
          Your roles do not grant access to the <code>{denied}</code> console. You were sent here
          instead.
        </p>
      ) : null}

      {children}
    </main>
  );
}
