'use client';

// The project list for the sidebar and the command menu, and whether the
// engine answers. Read once per navigation, since a project added in another
// tab should appear without a reload.
import type { Health } from '@gust/contracts';
import { usePathname } from 'next/navigation';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';

/** A project as the sidebar and the command menu list it. */
export type ProjectLink = { slug: string; health: Health; domain: string; icon: string | null; href: string };

const Ctx = createContext<{ projects: ProjectLink[] | null; engineUp: boolean | null } | null>(null);

function useCtx() {
  const v = useContext(Ctx);
  if (!v) throw new Error('outside ProjectsProvider');
  return v;
}

/** Every project, from the database; null until the first answer. */
export const useProjectLinks = () => useCtx().projects;
/** null while asking, false when the engine does not answer. */
export const useEngineUp = () => useCtx().engineUp;

export function ProjectsProvider({ children }: { children: ReactNode }) {
  const [projects, setProjects] = useState<ProjectLink[] | null>(null);
  const [engineUp, setEngineUp] = useState<boolean | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    fetch('/api/engine/containers')
      .then((r) => setEngineUp(r.ok))
      .catch(() => setEngineUp(false));
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the pathname is the trigger, the body does not read it
  useEffect(() => {
    fetch('/api/projects')
      .then((r) => (r.ok ? r.json() : null))
      .then((list: ProjectLink[] | null) => {
        if (Array.isArray(list)) setProjects(list);
      })
      .catch(() => null);
  }, [pathname]);

  const value = useMemo(() => ({ projects, engineUp }), [projects, engineUp]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
