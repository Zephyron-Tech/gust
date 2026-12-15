'use client';

// Deployments in the UI. The server runs every deploy and keeps it in the
// database; this store reads one service's deployments at a time
// (GET /api/deployments?project=&service=), page by page, and polls the first
// page of the lists a page shows while the tab is visible. A deploy started
// here is followed until it ends, so it gets a toast even after the reader
// has moved on to another page.
import { type Deployment, type DeployState, environmentOf, RUNNING_STATES } from '@gust/contracts';
import { useRouter } from 'next/navigation';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useToast } from './toast';
import { announceServerChange } from './useServerMetrics';

export type UiDeployment = Deployment & { containerId?: string };

type Page = { items: UiDeployment[]; nextCursor: string | null };

type List = {
  /** The first page, polled; null until it has loaded. */
  items: UiDeployment[] | null;
  /** Older pages, loaded on request. */
  more: UiDeployment[];
  nextCursor: string | null;
  loadingMore: boolean;
  /** The last request failed. */
  error: boolean;
};

const EMPTY: List = { items: null, more: [], nextCursor: null, loadingMore: false, error: false };

const keyOf = (project: string, service: string, state?: DeployState) => {
  const q = new URLSearchParams({ project, service });
  if (state) q.set('state', state);
  return q.toString();
};

const running = (d: Deployment) => RUNNING_STATES.includes(d.state);

/** Whether a list shows a deploy running in one environment: production, or the preview of `branch`. */
function busyIn(items: UiDeployment[] | null, branch?: string | null) {
  return (items ?? []).some((d) => {
    if (!running(d)) return false;
    const env = environmentOf(d);
    return branch ? env.kind === 'preview' && env.branch === branch : env.kind === 'production';
  });
}

interface Store {
  lists: Record<string, List>;
  subscribe: (key: string) => () => void;
  loadMore: (key: string) => void;
  deploy: (project: string, service: string, opts: { rollbackOf?: Deployment; tag?: string; branch?: string | null }) => void;
}

const Ctx = createContext<Store | null>(null);

function useStore() {
  const v = useContext(Ctx);
  if (!v) throw new Error('outside DeploymentsProvider');
  return v;
}

export function DeploymentsProvider({ children }: { children: ReactNode }) {
  const [lists, setLists] = useState<Record<string, List>>({});
  const listsRef = useRef(lists);
  listsRef.current = lists;
  // How many mounted components show each list.
  const subs = useRef(new Map<string, number>());
  // Deploys started in this tab, by id, with the list that shows them.
  const watching = useRef(new Map<string, string>());
  // Polls now instead of waiting for the timer; set by the polling effect.
  const kick = useRef<() => void>(() => {});
  const { notify } = useToast();
  const router = useRouter();

  const patch = useCallback((key: string, fn: (l: List) => Partial<List>) => {
    setLists((all) => {
      const prev = all[key] ?? EMPTY;
      return { ...all, [key]: { ...prev, ...fn(prev) } };
    });
  }, []);

  const fetchFirst = useCallback(
    async (key: string): Promise<UiDeployment[] | null> => {
      const res = await fetch(`/api/deployments?${key}`).catch(() => null);
      const page = res?.ok ? ((await res.json().catch(() => null)) as Page | null) : null;
      if (!page) {
        patch(key, () => ({ error: true }));
        return null;
      }
      patch(key, (l) => {
        // Older pages stay as loaded; what moved onto the first page leaves them.
        const more = l.more.filter((d) => !page.items.some((x) => x.id === d.id));
        return { items: page.items, more, nextCursor: more.length ? l.nextCursor : page.nextCursor, error: false };
      });
      for (const d of page.items) {
        if (watching.current.get(d.id) !== key || running(d)) continue;
        watching.current.delete(d.id);
        // A deploy pulls layers and removes old containers: the disk numbers on screen are out of date.
        announceServerChange();
        if (d.state === 'live')
          notify(
            `${d.project}/${d.service} is live`,
            `${d.trigger === 'rollback' ? 'Rolled back to' : 'Deployed'} ${d.sha} in ${d.duration ?? '?'}.`,
          );
        else notify('Deploy failed', `${d.project}/${d.service}: ${(d.error ?? 'see the log').replace(/\.+$/, '')}.`, 'err');
      }
      return page.items;
    },
    [notify, patch],
  );

  // One loop polls every list on screen plus the ones with a deploy started here.
  // Quick while a deploy moves, slow when nothing does: an idle tab should not ask
  // the database every second all day. A hidden tab does not ask at all.
  useEffect(() => {
    let off = false;
    let timer = 0;
    let gen = 0;
    const tick = async () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const mine = ++gen;
      const keys = new Set([...subs.current.keys(), ...watching.current.values()]);
      const pages = await Promise.all([...keys].map(fetchFirst));
      if (off || mine !== gen) return;
      const moving = pages.some((p) => p?.some(running)) || watching.current.size > 0;
      timer = window.setTimeout(tick, moving ? 1200 : 5000);
    };
    kick.current = () => void tick();
    void tick();
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      off = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchFirst]);

  const subscribe = useCallback(
    (key: string) => {
      const n = subs.current.get(key) ?? 0;
      subs.current.set(key, n + 1);
      // A list seen before shows at once and is refreshed; a new one loads now.
      if (n === 0) void fetchFirst(key);
      return () => {
        const left = (subs.current.get(key) ?? 1) - 1;
        if (left > 0) subs.current.set(key, left);
        else subs.current.delete(key);
      };
    },
    [fetchFirst],
  );

  const loadMore = useCallback(
    (key: string) => {
      const l = listsRef.current[key];
      if (!l?.nextCursor || l.loadingMore) return;
      const cursor = l.nextCursor;
      patch(key, () => ({ loadingMore: true }));
      void (async () => {
        const res = await fetch(`/api/deployments?${key}&cursor=${encodeURIComponent(cursor)}`).catch(() => null);
        const page = res?.ok ? ((await res.json().catch(() => null)) as Page | null) : null;
        patch(key, (x) => {
          if (!page) return { loadingMore: false, error: true };
          const seen = new Set([...(x.items ?? []), ...x.more].map((d) => d.id));
          return {
            loadingMore: false,
            error: false,
            more: [...x.more, ...page.items.filter((d) => !seen.has(d.id))],
            nextCursor: page.nextCursor,
          };
        });
      })();
    },
    [patch],
  );

  const deploy = useCallback<Store['deploy']>(
    (project, service, { rollbackOf, tag, branch }) => {
      const key = keyOf(project, service);
      if (busyIn(listsRef.current[key]?.items ?? null, branch)) return;
      const version = rollbackOf ? (rollbackOf.tag ?? rollbackOf.sha) : tag;
      if (!version) return;
      void (async () => {
        const res = await fetch('/api/deployments', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project, service, tag: version, rollbackOf: rollbackOf?.id, ...(branch && { branch }) }),
        }).catch(() => null);
        const body = (await res?.json().catch(() => null)) as { id?: string; error?: string } | null;
        if (!res?.ok || !body?.id) {
          notify('Deploy did not start', body?.error ?? 'Gust did not answer.', 'err');
          return;
        }
        watching.current.set(body.id, key);
        kick.current();
        router.push(`/projects/${project}/${service}/deployments/${body.id}`);
      })();
    },
    [notify, router],
  );

  const value = useMemo(() => ({ lists, subscribe, loadMore, deploy }), [lists, subscribe, loadMore, deploy]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * One service's deployments, newest first, polled while the component is
 * mounted. `items` is null until the first page has loaded. With `state` the
 * list holds only deployments in that state (e.g. the live ones).
 */
export function useServiceDeployments(project: string, service: string, state?: DeployState) {
  const { lists, subscribe, loadMore } = useStore();
  const key = keyOf(project, service, state);
  useEffect(() => subscribe(key), [key, subscribe]);
  const l = lists[key] ?? EMPTY;
  const items = useMemo(() => (l.items ? [...l.items, ...l.more] : null), [l.items, l.more]);
  return {
    items,
    error: l.error && !l.items,
    hasMore: l.nextCursor !== null,
    loadingMore: l.loadingMore,
    loadMore: useCallback(() => loadMore(key), [key, loadMore]),
    /** Whether a deploy runs in production, or in the preview of `branch`. */
    busy: (branch?: string | null) => busyIn(l.items, branch),
  };
}

/** Starts a deploy on the server and opens it. With `branch` it redeploys that preview instead of production. */
export function useDeploy() {
  return useStore().deploy;
}

/** One deployment with its log, polled while it is still running. */
export function useDeploymentDetail(id: string) {
  const [d, setD] = useState<UiDeployment | null | undefined>(undefined);
  useEffect(() => {
    let off = false;
    let timer = 0;
    const load = async () => {
      const res = await fetch(`/api/deployments/${id}`).catch(() => null);
      if (off) return;
      if (res?.status === 404) return setD(null);
      const next = res?.ok ? ((await res.json()) as UiDeployment) : undefined;
      if (off) return;
      if (next) setD(next);
      // Again soon while it runs; after a failed request too, rather than giving up.
      if (!next || running(next)) timer = window.setTimeout(load, next ? 700 : 3000);
    };
    void load();
    return () => {
      off = true;
      clearTimeout(timer);
    };
  }, [id]);
  /** undefined while loading, null when there is no such deployment. */
  return d;
}
