// Disk cleanup on the host: images no container uses, and stopped containers Gust
// created (kept after a stop, or left by a failed deploy). Volumes and the build
// cache are not touched. Only images and containers the socket proxy already allows.
import { LABEL } from '@gust/contracts';

import { docker } from './docker';

export type Usage = {
  unusedImages: number;
  unusedImageMb: number;
  stoppedGustContainers: number;
};

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export async function usage(): Promise<Usage> {
  const [images, containers] = await Promise.all([docker.listImages({ all: false }), docker.listContainers({ all: true })]);
  const inUse = new Set(containers.map((c) => c.ImageID));
  const unused = images.filter((i) => !inUse.has(i.Id));
  return {
    unusedImages: unused.length,
    unusedImageMb: mb(unused.reduce((sum, i) => sum + i.Size, 0)),
    stoppedGustContainers: containers.filter((c) => c.State !== 'running' && c.Labels[LABEL.managed] === 'true').length,
  };
}

export async function prune(opts: { images: boolean; containers: boolean }) {
  const result = { imagesDeleted: 0, containersDeleted: 0, spaceReclaimedMb: 0 };
  if (opts.containers) {
    const r = await docker.pruneContainers({ filters: { label: [`${LABEL.managed}=true`] } });
    result.containersDeleted = r.ContainersDeleted?.length ?? 0;
    result.spaceReclaimedMb += mb(r.SpaceReclaimed ?? 0);
  }
  if (opts.images) {
    // dangling=false prunes every image no container uses, not only untagged ones.
    const r = await docker.pruneImages({ filters: { dangling: ['false'] } });
    result.imagesDeleted = r.ImagesDeleted?.length ?? 0;
    result.spaceReclaimedMb += mb(r.SpaceReclaimed ?? 0);
  }
  return result;
}

// ── Scheduled: old app images ──────────────────────────────────────────────
// App images are the ones from Gust's registry (REGISTRY_HOST/…) or labelled
// gust.managed. Per repository the newest GUST_KEEP_IMAGES stay, so a rollback
// to a recent version needs no pull; older ones go unless a container uses them.
// Gust's own image and third-party images are never touched.

type ImageInfo = {
  Id: string;
  Created: number;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Labels?: Record<string, string> | null;
};

const repoOf = (ref: string) => {
  const at = ref.indexOf('@');
  if (at >= 0) return ref.slice(0, at);
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  return colon > slash ? ref.slice(0, colon) : ref;
};

/** Ids of images to delete: per repository all but the `keep` newest, never one in use. */
export function imagesToPrune(images: ImageInfo[], inUse: Set<string>, keep: number, registryHost: string | undefined): string[] {
  const byRepo = new Map<string, ImageInfo[]>();
  for (const img of images) {
    const refs = [...(img.RepoTags ?? []), ...(img.RepoDigests ?? [])].filter((r) => r !== '<none>:<none>' && r !== '<none>@<none>');
    const fromRegistry = registryHost ? refs.filter((r) => r.startsWith(`${registryHost}/`)) : [];
    const managed = img.Labels?.[LABEL.managed] === 'true';
    if (!fromRegistry.length && !managed) continue;
    const repo = repoOf(fromRegistry[0] ?? refs[0] ?? `untagged/${img.Id}`);
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), img]);
  }
  const out: string[] = [];
  for (const list of byRepo.values()) {
    list.sort((a, b) => b.Created - a.Created);
    for (const img of list.slice(Math.max(0, keep))) if (!inUse.has(img.Id)) out.push(img.Id);
  }
  return out;
}

export async function pruneOldAppImages(log: (line: string) => void = console.log) {
  const keep = Number(process.env.GUST_KEEP_IMAGES ?? 5);
  const [images, containers] = await Promise.all([docker.listImages({ all: false }), docker.listContainers({ all: true })]);
  const inUse = new Set(containers.map((c) => c.ImageID));
  const ids = imagesToPrune(images, inUse, keep, process.env.REGISTRY_HOST);
  let deleted = 0;
  for (const id of ids) {
    // force=false: Docker refuses an image a container still uses, whatever raced us.
    await docker
      .getImage(id)
      .remove({ force: false })
      .then(() => deleted++)
      .catch((e: Error) => log(`image cleanup: ${id.slice(7, 19)} kept: ${e.message}`));
  }
  if (ids.length) log(`image cleanup: deleted ${deleted} of ${ids.length} old app images (keeping ${keep} per repository)`);
  return { deleted };
}

/** Runs the cleanup an hour after start, then every GUST_IMAGE_CLEANUP_HOURS (default 6). 0 turns it off. */
export function scheduleImageCleanup(log: (line: string) => void = console.log) {
  const hours = Number(process.env.GUST_IMAGE_CLEANUP_HOURS ?? 6);
  if (!(hours > 0)) return;
  const tick = () => void pruneOldAppImages(log).catch((e: Error) => log(`image cleanup failed: ${e.message}`));
  setTimeout(tick, 60 * 60_000).unref();
  setInterval(tick, hours * 60 * 60_000).unref();
}

// The engine's server imports this module; tests import only the pure helpers.
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) scheduleImageCleanup();
