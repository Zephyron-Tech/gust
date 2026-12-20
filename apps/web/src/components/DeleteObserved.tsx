'use client';

import { Trash } from '@phosphor-icons/react/ssr';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useToast } from '@/lib/toast';
import { btn, Code, Panel } from './ui';

const field =
  'h-10 w-full rounded-[10px] border border-line bg-bg px-3 font-mono text-[13.5px] outline-none transition-colors focus:border-err';

/**
 * Deletes an adopted Compose stack from the server: its containers, and its data volumes
 * only when asked. The name has to be typed. The Compose folder on the host stays.
 */
export function DeleteObserved({ name, path }: { name: string; path: string }) {
  const router = useRouter();
  const { notify } = useToast();
  const [typed, setTyped] = useState('');
  const [data, setData] = useState(false);
  const [busy, setBusy] = useState(false);

  async function remove() {
    setBusy(true);
    const res = await fetch(`/api/observed/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: typed, deleteData: data }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { error?: string; volumes?: string[]; volumesKept?: string[] } | null;
    if (!res?.ok) {
      setBusy(false);
      return notify('Stack not deleted', body?.error ?? 'Try again in a moment.', 'err');
    }
    const kept = body?.volumesKept?.length ? `Data volumes kept: ${body.volumesKept.join(', ')}` : undefined;
    notify('Stack deleted', kept, 'ok');
    router.push('/observed');
  }

  return (
    <Panel className="max-w-3xl border-err/30 p-7">
      <h2 className="font-display text-[17px] font-semibold tracking-tight text-err">Delete stack</h2>
      <p className="mt-2 text-[13.5px] text-fg-3">
        Removes every container of <Code className="text-fg-2">{name}</Code> from the server. Its folder{' '}
        <Code className="text-fg-2">{path}</Code> stays on the host, so the stack can be started again with{' '}
        <Code className="text-fg-2">docker compose up -d</Code>; delete the folder by hand to remove it for good.
      </p>
      <label className="mt-4 flex items-start gap-3 text-[13.5px] text-fg-2">
        <input type="checkbox" checked={data} onChange={(e) => setData(e.target.checked)} className="mt-1" />
        <span>
          Also delete the data volumes (databases, uploads). <span className="text-err">This cannot be undone.</span> Without it the data is
          kept.
        </span>
      </label>
      <div className="mt-5 flex flex-wrap items-end gap-3">
        <label className="min-w-[240px] flex-1 space-y-1">
          <span className="text-[13px] text-fg-3">
            Type <span className="font-mono text-fg-2">{name}</span> to confirm
          </span>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className={field}
            autoComplete="off"
            spellCheck={false}
            aria-label="Stack name to confirm"
          />
        </label>
        <button type="button" disabled={busy || typed !== name} onClick={remove} className={btn.danger}>
          <Trash /> {busy ? 'Deleting…' : 'Delete stack'}
        </button>
      </div>
    </Panel>
  );
}
