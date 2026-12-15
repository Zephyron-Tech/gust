import { describe, expect, it } from 'vitest';

import { classifyImages, imagesToPrune } from './cleanup';

const img = (Id: string, Created: number, tag: string, Labels: Record<string, string> = {}) => ({ Id, Created, RepoTags: [tag], Labels });

describe('imagesToPrune', () => {
  const reg = '127.0.0.1:5050';
  it('keeps the newest per repository and anything in use', () => {
    const images = [
      img('a1', 1, `${reg}/shop/web:a1`),
      img('a2', 2, `${reg}/shop/web:a2`),
      img('a3', 3, `${reg}/shop/web:a3`),
      img('b1', 1, `${reg}/shop/api:b1`),
      img('x', 1, 'postgres:17'),
      img('g', 1, 'ghcr.io/zephyron-tech/gust:latest'),
    ];
    expect(imagesToPrune(images, new Set(), 2, reg)).toEqual(['a1']);
    expect(imagesToPrune(images, new Set(['a1']), 1, reg).sort()).toEqual(['a2']);
  });
  it('treats gust.managed images as app images', () => {
    const images = [img('m1', 1, 'app:1', { 'gust.managed': 'true' }), img('m2', 2, 'app:2', { 'gust.managed': 'true' })];
    expect(imagesToPrune(images, new Set(), 1, undefined)).toEqual(['m1']);
  });
});

describe('classifyImages', () => {
  const image = (Id: string, tag: string | null, extra: Record<string, unknown> = {}) => ({
    Id,
    Created: 1,
    Size: 400 * 1024 * 1024,
    RepoTags: tag ? [tag] : [],
    ...extra,
  });
  it('removes only images no container uses', () => {
    const plan = classifyImages([image('a', 'app:1'), image('b', 'app:2')], [{ ImageID: 'a' }], { refs: [], ids: [] });
    expect(plan.remove.map((i) => i.Id)).toEqual(['b']);
    expect(plan.kept).toEqual([]);
  });
  it('never removes an image a deploy has just pulled', () => {
    const images = [image('new', '127.0.0.1:5050/billing/web:16dcf982a175'), image('old', 'x:1')];
    const byRef = classifyImages(images, [], { refs: ['127.0.0.1:5050/billing/web:16dcf982a175'], ids: [] });
    expect(byRef.remove.map((i) => i.Id)).toEqual(['old']);
    expect(byRef.kept).toEqual([
      expect.objectContaining({ image: '127.0.0.1:5050/billing/web:16dcf982a175', reason: expect.stringContaining('deploy') }),
    ]);
    const byId = classifyImages(images, [], { refs: [], ids: ['new'] });
    expect(byId.remove.map((i) => i.Id)).toEqual(['old']);
  });
  it('keeps the base of an image that stays and says why', () => {
    const images = [image('base', 'base:1'), image('child', 'child:1', { ParentId: 'base' })];
    const plan = classifyImages(images, [{ ImageID: 'child' }], { refs: [], ids: [] });
    expect(plan.remove).toEqual([]);
    expect(plan.kept[0]).toMatchObject({ image: 'base:1', reason: 'it is the base layer of child:1' });
  });
  it('treats an image as used when a container was made from its tag, whatever ids say', () => {
    // containerd store: the container reports the platform manifest, the list shows the index digest.
    const plan = classifyImages(
      [image('index-digest', 'busybox:1.37.0-musl')],
      [{ ImageID: 'manifest-digest', Image: 'busybox:1.37.0-musl' }],
      { refs: [], ids: [] },
    );
    expect(plan.remove).toEqual([]);
  });
  it('matches docker.io/library names', () => {
    const plan = classifyImages([image('x', 'redis:alpine')], [{ ImageID: 'y', Image: 'docker.io/library/redis:alpine' }], {
      refs: [],
      ids: [],
    });
    expect(plan.remove).toEqual([]);
  });
  it('counts exactly what it removes', () => {
    const plan = classifyImages([image('a', null), image('b', 'x:1')], [], { refs: [], ids: [] });
    expect(plan.remove).toHaveLength(2);
  });
});
