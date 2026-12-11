'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LocalTime } from '@/components/LocalTime';
import { btn, Code, Panel } from '@/components/ui';
import type { SessionRow } from '@/lib/sessions-db';

/** A short name for a browser from its user agent, e.g. "Firefox on macOS". */
function browser(ua: string | null) {
  if (!ua) return 'Unknown client';
  const name = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /curl\//.test(ua)
            ? 'curl'
            : 'Browser';
  const os = /Mac OS X/.test(ua)
    ? 'macOS'
    : /Windows/.test(ua)
      ? 'Windows'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${name} on ${os}` : name;
}

/**
 * Everyone signed in to Gust, one row per session, with a button that signs a
 * session out at its next request. Admins only (the page renders it only for
 * them, and the API refuses anyone else).
 */
export function SessionsPanel({ sessions, currentId }: { sessions: SessionRow[]; currentId: string | null }) {
  const router = useRouter();
  const [target, setTarget] = useState<SessionRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function revoke() {
    if (!target) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/sessions/${encodeURIComponent(target.id)}`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res?.ok && res?.status !== 404) {
      const body = (await res?.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error ?? 'Could not reach the server. Try again.');
      return;
    }
    const own = target.id === currentId;
    setTarget(null);
    if (own) window.location.assign('/login');
    else router.refresh();
  }

  return (
    <Panel className="p-6">
      <h2 className="mb-1 font-display text-[17px]">Sessions</h2>
      <p className="mb-4 text-[14px] text-fg-3">
        Signed in now. A session lasts 24 hours from sign-in; signing one out takes effect at its next request.
      </p>
      {sessions.length === 0 ? (
        <p className="text-[14.5px] text-fg-2">No active sessions.</p>
      ) : (
        <ul className="divide-y divide-line">
          {sessions.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3 text-[14.5px]">
              <div className="min-w-0 flex-1">
                <div className="truncate text-fg">
                  {s.name} <span className="text-fg-3">· {s.email}</span>
                  {s.id === currentId && <span className="ml-2 text-[13px] text-fg-3">(this session)</span>}
                </div>
                <div className="truncate text-[13.5px] text-fg-3">
                  {s.role === 'admin' ? 'Admin' : 'Member'} · {browser(s.userAgent)}
                  {s.ip && (
                    <>
                      {' · '}
                      <Code>{s.ip}</Code>
                    </>
                  )}{' '}
                  · signed in <LocalTime iso={s.createdAt} /> · ends <LocalTime iso={s.expiresAt} />
                </div>
              </div>
              <button type="button" className={btn.secondary} onClick={() => setTarget(s)}>
                Sign out
              </button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={target !== null}
        onOpenChange={(next) => !busy && !next && setTarget(null)}
        title="Sign out this session?"
        description={
          <>
            {target && (
              <>
                {target.name} ({target.email}) is signed out of {browser(target.userAgent)} at their next request.
                {target.id === currentId && ' This is your own session: you go back to the sign-in page.'} An Authentik user can sign in
                again unless they are also removed in Authentik.
              </>
            )}
            {error && <span className="mt-3 block text-err">{error}</span>}
          </>
        }
        actions={
          <>
            <button type="button" className={btn.ghost} disabled={busy} onClick={() => setTarget(null)}>
              Cancel
            </button>
            <button type="button" className={btn.danger} disabled={busy} onClick={revoke}>
              {busy ? 'Signing out…' : 'Sign out'}
            </button>
          </>
        }
      />
    </Panel>
  );
}
