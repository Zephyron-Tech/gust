// Disk cleanup on the host: images no container uses, and stopped containers Gust
// created (kept after a stop, or left by a failed deploy). Volumes and the build
// cache are not touched. Only images and containers the socket proxy already allows.
//
// Images are removed one by one (never with Docker's own prune), for two reasons: the
// number shown as "unused" must be exactly what a cleanup removes, and an image a deploy
// has just pulled (no container yet) must survive. What stays comes with the reason.
import { LABEL } from '@gust/contracts';

import { docker } from './docker';
import { imagesInDeploy, isDeploying } from './inflight';

export type KeptImage = { image: string; mb: number; reason: string };

export type Usage = {
  unusedImages: number;
  unusedImageMb: number;
  stoppedGustContainers: number;
  /** Images no container uses that a cleanup still leaves, and why. */
  kept: KeptImage[];
};

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

type ImageInfo = {
  Id: string;
  ParentId?: string;
  Created: number;
  Size: number;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Labels?: Record<string, string> | null;
};
type ContainerInfo = { ImageID: string; Image?: string; Names?: string[] };

const normalizeRef = (r: string) => r.replace(/^docker\.io\//, '').replace(/^library\//, '');
const tagsOf = (i: ImageInfo) => (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>');
const nameOf = (i: ImageInfo) => tagsOf(i)[0] ?? i.RepoDigests?.[0] ?? i.Id.replace('sha256:', '').slice(0, 12);

/**
 * Splits the images no container uses into those a cleanup removes and those it keeps, with the reason.
 * `deploying` is whatever a deploy is pulling or starting: tags (refs) and ids.
 */
export function classifyImages(images: ImageInfo[], containers: ContainerInfo[], deploying: { refs: string[]; ids: string[] }) {
  const usedBy = new Map<string, string>();
  const nameOfContainer = (c: ContainerInfo) => c.Names?.[0]?.replace(/^\//, '') ?? 'a container';
  for (const c of containers) if (!usedBy.has(c.ImageID)) usedBy.set(c.ImageID, nameOfContainer(c));
  // With the containerd image store a container's ImageID can be the platform manifest while the image
  // list shows the index digest, so ids alone miss some matches. The reference the container was made from
  // (a tag, or an id) catches those.
  const usedRef = new Map<string, string>();
  for (const c of containers) if (c.Image) usedRef.set(normalizeRef(c.Image), nameOfContainer(c));
  const holder = (i: ImageInfo) =>
    usedBy.get(i.Id) ??
    tagsOf(i)
      .map((t) => usedRef.get(normalizeRef(t)))
      .find(Boolean);
  const unused = images.filter((i) => !holder(i));
  const keep = new Map<string, string>();
  for (const i of unused) {
    if (deploying.ids.includes(i.Id) || tagsOf(i).some((t) => deploying.refs.includes(t))) keep.set(i.Id, 'a deploy is using it right now');
  }
  // The base of an image that stays cannot go either.
  for (const i of images) {
    if (!i.ParentId) continue;
    const childStays = !!holder(i) || keep.has(i.Id);
    if (childStays && unused.some((u) => u.Id === i.ParentId) && !keep.has(i.ParentId))
      keep.set(i.ParentId, `it is the base layer of ${nameOf(i)}`);
  }
  return {
    remove: unused.filter((i) => !keep.has(i.Id)),
    kept: unused.filter((i) => keep.has(i.Id)).map((i) => ({ image: nameOf(i), mb: mb(i.Size), reason: keep.get(i.Id) as string })),
  };
}

async function deployingNow() {
  const refs = imagesInDeploy();
  const ids = (
    await Promise.all(
      refs.map((r) =>
        docker
          .getImage(r)
          .inspect()
          .then(
            (x) => x.Id,
            () => null,
          ),
      ),
    )
  ).filter(Boolean) as string[];
  return { refs, ids };
}

export async function usage(): Promise<Usage> {
  const [images, containers, deploying] = await Promise.all([
    docker.listImages({ all: false }),
    docker.listContainers({ all: true }),
    deployingNow(),
  ]);
  const { remove, kept } = classifyImages(images, containers, deploying);
  return {
    unusedImages: remove.length,
    unusedImageMb: mb(remove.reduce((sum, i) => sum + i.Size, 0)),
    stoppedGustContainers: containers.filter((c) => c.State !== 'running' && c.Labels[LABEL.managed] === 'true').length,
    kept,
  };
}

/** Removes one image by every tag it has (Docker refuses to delete a multi-tag image by id), else by id. */
async function removeImage(i: ImageInfo) {
  const tags = tagsOf(i);
  // A deploy may have started on this tag since the list was read.
  if (tags.some(isDeploying)) throw new Error('a deploy is using it right now');
  if (tags.length === 0) return docker.getImage(i.Id).remove({ force: false });
  for (const t of tags) await docker.getImage(t).remove({ force: false });
}

export async function prune(opts: { images: boolean; containers: boolean }) {
  const result = { imagesDeleted: 0, containersDeleted: 0, spaceReclaimedMb: 0, kept: [] as KeptImage[] };
  if (opts.containers) {
    const r = await docker.pruneContainers({ filters: { label: [`${LABEL.managed}=true`] } });
    result.containersDeleted = r.ContainersDeleted?.length ?? 0;
    result.spaceReclaimedMb += mb(r.SpaceReclaimed ?? 0);
  }
  if (opts.images) {
    // Listed after the containers went: their images are free now.
    const [images, containers, deploying] = await Promise.all([
      docker.listImages({ all: false }),
      docker.listContainers({ all: true }),
      deployingNow(),
    ]);
    const plan = classifyImages(images, containers, deploying);
    result.kept.push(...plan.kept);
    // Children before parents, so a base layer is free by the time its turn comes.
    for (const i of [...plan.remove].sort((a, b) => b.Created - a.Created)) {
      try {
        await removeImage(i);
        result.imagesDeleted++;
        result.spaceReclaimedMb += mb(i.Size);
      } catch (e) {
        result.kept.push({
          image: nameOf(i),
          mb: mb(i.Size),
          reason: (e as Error).message.split('\n')[0]?.slice(0, 160) ?? 'Docker refused',
        });
      }
    }
  }
  return result;
}

// ── Scheduled: old app images ──────────────────────────────────────────────
// App images are the ones from Gust's registry (REGISTRY_HOST/…) or labelled
// gust.managed. Per repository the newest GUST_KEEP_IMAGES stay, so a rollback
// to a recent version needs no pull; older ones go unless a container uses them.
// Gust's own image and third-party images are never touched.

type PruneInfo = {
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
export function imagesToPrune(images: PruneInfo[], inUse: Set<string>, keep: number, registryHost: string | undefined): string[] {
  const byRepo = new Map<string, PruneInfo[]>();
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
  // What a deploy is pulling or starting right now is never old.
  for (const id of (await deployingNow()).ids) inUse.add(id);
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
