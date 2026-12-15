// What the deploy dialog lists for an image repository: every tag with the commit it was built from.
// The image's own labels come first (the deploy action sets them at build time); for older images
// the deployments Gust already ran with that tag fill the gaps. Pure, so it can be tested.

export type TagMeta = { tag: string; created: string | null; message: string | null; author: string | null };
export type PastDeploy = { tag: string; message: string; author: string; createdAt: string };
export type DeployImage = TagMeta;

/** Newest build first. A tag keeps what its labels say and borrows only what they lack. */
export function mergeImages(tags: TagMeta[], past: PastDeploy[]): DeployImage[] {
  const byTag = new Map<string, PastDeploy>();
  // `past` is newest first: the first row of a tag is its latest deploy.
  for (const p of past) if (!byTag.has(p.tag)) byTag.set(p.tag, p);
  return tags
    .map((t) => {
      const p = byTag.get(t.tag);
      return {
        tag: t.tag,
        created: t.created ?? p?.createdAt ?? null,
        message: t.message ?? p?.message ?? null,
        author: t.author ?? p?.author ?? null,
      };
    })
    .sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
}
