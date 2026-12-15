import { describe, expect, it } from 'vitest';

import { holdImage, imagesInDeploy, isDeploying } from './inflight';

describe('holdImage', () => {
  it('holds an image until every deploy of it has ended', () => {
    const a = holdImage('app:1');
    const b = holdImage('app:1');
    expect(isDeploying('app:1')).toBe(true);
    a();
    expect(imagesInDeploy()).toEqual(['app:1']);
    b();
    expect(isDeploying('app:1')).toBe(false);
  });
});
