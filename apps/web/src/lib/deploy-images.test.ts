import { describe, expect, it } from 'vitest';

import { mergeImages } from './deploy-images';

const tag = (t: string, created: string | null, message: string | null = null, author: string | null = null) => ({
  tag: t,
  created,
  message,
  author,
});

describe('mergeImages', () => {
  it('lists the newest build first, not the highest tag', () => {
    // f2071886ff10 sorts above 16dcf982a175 as text; the build time says otherwise.
    const out = mergeImages([tag('f2071886ff10', '2026-12-14T10:00:00Z'), tag('16dcf982a175', '2026-12-15T09:00:00Z')], []);
    expect(out.map((i) => i.tag)).toEqual(['16dcf982a175', 'f2071886ff10']);
  });
  it('keeps what the labels say and fills the rest from past deploys', () => {
    const out = mergeImages(
      [tag('a', '2026-12-15T09:00:00Z', 'From labels', null)],
      [{ tag: 'a', message: 'From a deploy', author: 'Jan', createdAt: '2026-12-15T09:05:00Z' }],
    );
    expect(out[0]).toMatchObject({ message: 'From labels', author: 'Jan' });
  });
  it('falls back to the deploy time when the image has no build time', () => {
    const out = mergeImages(
      [tag('a', null), tag('b', '2026-12-15T08:00:00Z')],
      [{ tag: 'a', message: 'm', author: 'x', createdAt: '2026-12-15T09:00:00Z' }],
    );
    expect(out.map((i) => i.tag)).toEqual(['a', 'b']);
  });
});
