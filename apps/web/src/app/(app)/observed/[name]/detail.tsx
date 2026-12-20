'use client';

import type { ObservedContainer, ObservedStack } from '@gust/contracts';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DeleteObserved } from '@/components/DeleteObserved';
import { RefreshButton, withMinimumSpin } from '@/components/RefreshButton';
import { btn, Code, cx, PageHead, Panel, Table, Tag, Td } from '@/components/ui';
import { authClient } from '@/lib/auth-client';
import { size } from '@/lib/format';
import { useToast } from '@/lib/toast';

type Action = 'restart' | 'stop' | 'start';

/** One adopted stack: its containers, start/stop/restart, and logs for admins. */
export function ObservedDetail({ name }: { name: string }) {
  const { notify } = useToast();
  const { data: session } = authClient.useSession();
  const admin = (session?.user as { role?: string } | undefined)?.role === 'admin';

  const [stack, setStack] = useState<ObservedStack | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [armed, setArmed] = useState<Action | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [logOf, setLogOf] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch('/api/observed', { cache: 'no-store' }).catch(() => null);
    if (!res?.ok) return setError('The engine did not answer. Try again in a moment.');
    setError(null);
    const all = (await res.json()) as ObservedStack[];
    setStack(all.find((s) => s.name === name) ?? null);
  }, [name]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 15_000);
    return () => clearInterval(timer);
  }, [load]);

  async function refresh() {
    setRefreshing(true);
    await withMinimumSpin(load());
    setRefreshing(false);
  }

  async function act(action: Action) {
    // Stopping and restarting take a second click; starting is harmless.
    if (action !== 'start' && armed !== action) return setArmed(action);
    setArmed(null);
    setBusy(action);
    const res = await fetch(`/api/observed/${encodeURIComponent(name)}/${action}`, { method: 'POST' }).catch(() => null);
    setBusy(null);
    if (!res?.ok) {
      const body = (await res?.json().catch(() => null)) as { error?: string } | null;
      return notify('Not done', body?.error ?? `${name}: ${action} failed. Try again.`, 'err');
    }
    notify('Done', `${name}: ${action} sent to every container.`, 'ok');
    void load();
  }

  if (stack === null) {
    return (
      <div className="view-in space-y-7">
        <PageHead title={name} sub="This stack is not on the server (or not in a watched folder)." />
        <Link href="/observed" className={btn.secondary}>
          All observed stacks
        </Link>
      </div>
    );
  }

  const running = stack?.containers.filter((c) => c.state === 'running').length ?? 0;
  const memory = stack?.containers.reduce((sum, c) => sum + (c.memoryMb ?? 0), 0) ?? 0;
  return (
    <div className="view-in space-y-7">
      <PageHead
        title={name}
        sub={stack ? `${running} of ${stack.containers.length} containers running${memory > 0 ? ` · ${size(memory)}` : ''}` : 'Loading…'}
        actions={<RefreshButton onClick={() => void refresh()} loading={refreshing} />}
      />

      {error ? <p className="rounded-2xl border border-err/30 bg-err/10 px-5 py-3.5 text-[14px] text-err">{error}</p> : null}

      {stack ? (
        <>
          <Panel className="space-y-2 px-6 py-5 text-[14.5px]">
            <p className="text-fg-3">
              Folder <Code className="text-fg-2">{stack.path}</Code>
            </p>
            <p className="text-fg-3">
              Domains{' '}
              {stack.domains.length ? (
                stack.domains.map((d) => (
                  <a key={d} href={`https://${d}`} target="_blank" rel="noreferrer" className="mr-3 text-accent hover:underline">
                    {d}
                  </a>
                ))
              ) : (
                <span>none</span>
              )}
            </p>
            {admin ? (
              <div className="flex flex-wrap gap-2 pt-2">
                {(['start', 'restart', 'stop'] as const).map((a) => (
                  <button key={a} type="button" className={btn.secondary} disabled={busy !== null} onClick={() => void act(a)}>
                    {busy === a
                      ? `${a === 'stop' ? 'Stopping' : a === 'start' ? 'Starting' : 'Restarting'}…`
                      : armed === a
                        ? `Really ${a}?`
                        : a[0]?.toUpperCase() + a.slice(1)}
                  </button>
                ))}
              </div>
            ) : null}
          </Panel>

          <Table head={['Service', 'Image', 'State', 'Memory', 'Ports and data', '']}>
            {stack.containers.map((c) => (
              <ContainerRow key={c.id} c={c} admin={admin} onLogs={() => setLogOf(c.id)} />
            ))}
          </Table>

          {admin ? <DeleteObserved name={name} path={stack.path} /> : null}

          {logOf && admin ? (
            <Logs id={logOf} name={stack.containers.find((c) => c.id === logOf)?.name ?? ''} onClose={() => setLogOf(null)} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ContainerRow({ c, admin, onLogs }: { c: ObservedContainer; admin: boolean; onLogs: () => void }) {
  const bad = c.state === 'restarting' || c.state === 'dead' || c.health === 'unhealthy';
  return (
    <tr>
      <Td>
        <p className="font-medium text-fg">{c.name}</p>
        {c.database ? <Tag>{c.database}</Tag> : null}
      </Td>
      <Td>
        <Code className="text-fg-3">{c.image}</Code>
      </Td>
      <Td>
        <span className={cx('inline-flex items-center gap-1.5', bad ? 'text-err' : 'text-fg-2')}>
          <span className={cx('inline-block size-1.5 rounded-full', bad ? 'bg-err' : c.state === 'running' ? 'bg-ok' : 'bg-fg-3')} />
          {c.state === 'running' ? c.status : c.state}
        </span>
        {c.restartCount > 0 ? <p className="text-[12.5px] text-fg-3">{c.restartCount} restarts</p> : null}
      </Td>
      <Td className="tabular-nums">{c.memoryMb ? size(c.memoryMb) : '—'}</Td>
      <Td className="text-[12.5px] text-fg-3">
        {c.published.length ? <p>Published: {c.published.join(', ')}</p> : null}
        {c.binds.length ? <p>Folders: {c.binds.join(', ')}</p> : null}
        {c.volumes.length ? <p>Volumes: {c.volumes.join(', ')}</p> : null}
        {!c.published.length && !c.binds.length && !c.volumes.length ? '—' : null}
      </Td>
      <Td className="text-right">
        {admin ? (
          <button type="button" className={btn.secondary} onClick={onLogs}>
            Logs
          </button>
        ) : null}
      </Td>
    </tr>
  );
}

function Logs({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const [status, setStatus] = useState('Connecting…');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLines([]);
    setStatus('Connecting…');
    const es = new EventSource(`/api/observed/containers/${id}/logs`);
    es.addEventListener('open', () => setStatus(`Following ${name}`));
    es.addEventListener('log', (e) => {
      const raw = (e as MessageEvent<string>).data;
      setLines((l) => [...l.slice(-500), raw.replace(/^\S+\s/, '')]);
    });
    es.addEventListener('error', () => setStatus('Log stream closed. The container may have stopped, or the engine is unreachable.'));
    return () => es.close();
  }, [id, name]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll again whenever a new line arrives
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 text-[14px] text-fg-3">
        <span>{status}</span>
        <button type="button" onClick={onClose} className="ml-auto rounded-lg px-2 py-1 font-medium text-accent hover:bg-accent-soft">
          Close
        </button>
      </div>
      <div
        ref={box}
        className="h-[420px] overflow-auto rounded-2xl border border-line bg-log px-6 py-5 font-mono text-[13px] leading-[1.8] text-[#d6d5e4]"
      >
        {lines.map((l, i) => (
          <div key={i} className="break-all">
            {l}
          </div>
        ))}
        {lines.length === 0 && <p className="text-[#5d5c74]">Waiting for output…</p>}
      </div>
    </div>
  );
}
