'use client';

import { Dialog } from '@base-ui/react/dialog';
import { environmentOf } from '@gust/contracts';
import { Check, Rocket } from '@phosphor-icons/react/ssr';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

import { ServicePower } from '@/components/PowerControls';
import { btn, cx } from '@/components/ui';
import { useDeploy, useServiceDeployments } from '@/lib/deployments';
import { useEngineUp } from '@/lib/projects-client';
import { useIndicator } from '@/lib/useIndicator';

const TABS = ['deployments', 'domains', 'databases', 'environment', 'logs', 'settings'] as const;

export function ServiceTabs({ base, stateful }: { base: string; stateful: boolean }) {
  const path = usePathname();
  const tabs = stateful ? (['environment', 'logs', 'settings'] as const) : TABS;
  const [pending, setPending] = useState<{ tab: string; from: string } | null>(null);
  const current = tabs.find((t) => path === `${base}/${t}` || path.startsWith(`${base}/${t}/`)) ?? null;
  const active = pending && pending.from === path ? pending.tab : current;
  const { ref, style } = useIndicator<HTMLElement>(active);
  return (
    <nav ref={ref} aria-label="Service" className="relative flex gap-1 border-b border-line">
      <span aria-hidden className="absolute top-0 left-0 rounded-full bg-accent" style={style('underline')} />
      {tabs.map((t) => {
        const href = `${base}/${t}`;
        const on = active === t;
        return (
          <Link
            key={t}
            href={href}
            data-key={t}
            onClick={() => setPending({ tab: t, from: path })}
            aria-current={on ? 'page' : undefined}
            className={cx('px-3.5 py-3 text-[15px] capitalize transition-colors duration-200', on ? 'text-fg' : 'text-fg-2 hover:text-fg')}
          >
            {t}
          </Link>
        );
      })}
    </nav>
  );
}

// A stateful service has no deploy and no power button: the engine has no restart for it yet.
export function ProjectActions({
  project,
  service,
  stateful,
  image,
  stopped,
}: {
  project: string;
  service: string;
  stateful: boolean;
  image: string;
  stopped: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <Link href={`/projects/${project}/${service}/logs`} className={btn.secondary}>
        View logs
      </Link>
      {!stateful && (
        <>
          <ServicePower project={project} service={service} stopped={stopped} />
          <DeployDialog project={project} service={service} image={image} />
        </>
      )}
    </div>
  );
}

type ImageRow = { tag: string; created: string | null; message: string | null; author: string | null };

// Picks an image tag from the registry and deploys it through the engine.
function DeployDialog({ project, service, image }: { project: string; service: string; image: string }) {
  const deploy = useDeploy();
  const { items, busy } = useServiceDeployments(project, service);
  const [open, setOpen] = useState(false);
  const [tags, setTags] = useState<ImageRow[] | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const live = items?.find((d) => d.state === 'live' && environmentOf(d).kind === 'production')?.tag;
  // The newest production attempt, when it failed: that row is marked.
  const latest = items?.find((d) => environmentOf(d).kind === 'production');
  const failed = latest?.state === 'failed' ? (latest.tag ?? latest.sha) : undefined;

  useEffect(() => {
    if (!open) return;
    setTags(null);
    fetch(`/api/registry/tags?repo=${encodeURIComponent(image)}`)
      .then((r) => (r.ok ? r.json() : { tags: [] }))
      .then((b: { tags?: ImageRow[] }) => {
        // Newest build first: that is what a plain confirm deploys.
        const list = b.tags ?? [];
        setTags(list);
        setTag(list[0]?.tag ?? null);
      })
      .catch(() => setTags([]));
  }, [open, image]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger className={btn.primary} disabled={busy()}>
        <Rocket /> Deploy
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/40 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup className="fixed top-[20vh] left-1/2 z-50 w-[520px] -translate-x-1/2 rounded-2xl border border-raised-line bg-raised p-6 shadow-pop transition-[scale,opacity] duration-200 ease-[var(--ease-out)] data-ending-style:scale-[0.97] data-ending-style:opacity-0 data-starting-style:scale-[0.97] data-starting-style:opacity-0">
          <Dialog.Title className="font-display text-[20px] font-semibold tracking-tight">
            Deploy {project}/{service}
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-[14px] text-fg-3">
            Pick an image from the registry. The engine starts it next to the running one and switches over without dropping requests.
          </Dialog.Description>
          <fieldset className="mt-5 max-h-[46vh] space-y-1.5 overflow-y-auto" aria-label="Image tag">
            {tags === null && (
              <div role="status" aria-busy="true" aria-label="Loading tags from the registry" className="space-y-1.5">
                <span className="skeleton block h-[46px] rounded-xl" />
                <span className="skeleton block h-[46px] rounded-xl" />
              </div>
            )}
            {tags?.length === 0 && (
              <p className="py-3 text-[14px] text-fg-3">
                No images of <span className="font-mono text-[13px]">{image}</span> in the registry yet. Build one on GitHub: Gust starts
                the workflow, which builds the image and deploys it.
              </p>
            )}
            {tags?.map((t) => (
              <label
                key={t.tag}
                className={cx(
                  'flex w-full cursor-pointer items-start justify-between gap-3 rounded-xl border px-4 py-3 transition-colors duration-150 has-focus-visible:outline-2 has-focus-visible:outline-accent',
                  tag === t.tag ? 'border-accent bg-accent-soft' : 'border-line hover:border-fg-3',
                )}
              >
                <input type="radio" name="tag" value={t.tag} checked={tag === t.tag} onChange={() => setTag(t.tag)} className="sr-only" />
                <span className="min-w-0 space-y-0.5">
                  <span className="block truncate text-[14.5px] font-medium">
                    {t.message ?? <span className="text-fg-3">No commit message recorded</span>}
                  </span>
                  <span className="block truncate text-[13px] text-fg-3">
                    <span className="font-mono text-[12.5px]">{t.tag}</span>
                    {t.author ? ` · ${t.author}` : ''}
                    {t.created ? ` · ${new Date(t.created).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2 pt-0.5 text-[12.5px] font-medium">
                  {t.tag === live && <span className="rounded-md bg-ok/14 px-2 py-0.5 text-ok">Live</span>}
                  {t.tag === failed && <span className="rounded-md bg-err/14 px-2 py-0.5 text-err">Failed</span>}
                  {tag === t.tag && <Check size={16} weight="bold" className="pop-in text-accent" />}
                </span>
              </label>
            ))}
          </fieldset>
          <BuildOnGithub project={project} />
          <div className="mt-6 flex justify-end gap-2">
            <Dialog.Close className={btn.ghost}>Cancel</Dialog.Close>
            <button
              type="button"
              className={btn.primary}
              disabled={!tag}
              onClick={() => {
                if (!tag) return;
                setOpen(false);
                deploy(project, service, { tag });
              }}
            >
              <Rocket /> Deploy {tag ?? ''}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type BuildResult = { ok: boolean; at: string; url: string | null; error: string | null } | null;

// Starts the project's GitHub Actions deploy workflow from Gust: it builds the newest commit of the
// production branch and deploys it. The worker does the dispatch; this follows how it went.
function BuildOnGithub({ project }: { project: string }) {
  const [state, setState] = useState<'idle' | 'asking' | 'done'>('idle');
  const [result, setResult] = useState<BuildResult>(null);

  async function start() {
    setState('asking');
    setResult(null);
    const since = Date.now() - 2000;
    const res = await fetch(`/api/projects/${project}/build`, { method: 'POST' }).catch(() => null);
    if (!res?.ok) {
      setResult({ ok: false, at: '', url: null, error: 'Gust could not queue the request. Try again.' });
      return setState('done');
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const body = (await fetch(`/api/projects/${project}/build`, { cache: 'no-store' })
        .then((r) => r.json())
        .catch(() => null)) as { last: BuildResult } | null;
      if (body?.last && Date.parse(body.last.at) >= since) {
        setResult(body.last);
        return setState('done');
      }
    }
    setResult({ ok: false, at: '', url: null, error: 'The worker did not answer in time. Check Logs of the worker.' });
    setState('done');
  }

  return (
    <div className="mt-4 space-y-2 border-t border-line pt-4">
      <button type="button" className={btn.secondary} disabled={state === 'asking'} onClick={() => void start()}>
        {state === 'asking' ? 'Asking GitHub…' : 'Build and deploy on GitHub'}
      </button>
      {state === 'done' && result?.ok ? (
        <p className="text-[13.5px] text-fg-3">
          Started. The workflow builds the image, then Gust deploys it; follow it in Deployments
          {result.url ? (
            <>
              {' '}
              or{' '}
              <a href={result.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                on GitHub
              </a>
            </>
          ) : null}
          .
        </p>
      ) : null}
      {state === 'done' && result && !result.ok ? <p className="text-[13.5px] text-err">{result.error}</p> : null}
    </div>
  );
}

/** Shown when the engine does not answer. */
export function EngineNotice() {
  const engineUp = useEngineUp();
  if (engineUp !== false) return null;
  return (
    <p className="fade-in rounded-2xl border border-warn/35 bg-warn/10 px-5 py-3.5 text-[14.5px]">
      The engine is not answering, so deploys and live logs wait. Running apps keep serving.{' '}
      {process.env.NODE_ENV === 'production' ? (
        <>
          On the server run <span className="font-mono text-[13px]">gust status</span>, then{' '}
          <span className="font-mono text-[13px]">gust logs engine</span>.
        </>
      ) : (
        <>
          Start it with <span className="font-mono text-[13px]">pnpm dev:engine</span> and the dev stack with{' '}
          <span className="font-mono text-[13px]">pnpm infra:up</span>.
        </>
      )}
    </p>
  );
}
