import { describe, expect, it } from 'vitest';

import { imagesToPrune } from './cleanup';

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
