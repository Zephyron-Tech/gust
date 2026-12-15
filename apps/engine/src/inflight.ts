// Images a deploy is pulling or starting right now. Cleanup must not remove them:
// a pulled image has no container until the deploy creates one a moment later.
const inDeploy = new Map<string, number>();

/** Marks an image as being deployed; call the returned function when the deploy ends. */
export function holdImage(ref: string): () => void {
  inDeploy.set(ref, (inDeploy.get(ref) ?? 0) + 1);
  return () => {
    const n = (inDeploy.get(ref) ?? 1) - 1;
    if (n <= 0) inDeploy.delete(ref);
    else inDeploy.set(ref, n);
  };
}

export const imagesInDeploy = () => [...inDeploy.keys()];
export const isDeploying = (ref: string) => inDeploy.has(ref);
