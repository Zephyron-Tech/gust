import { describe, expect, it } from 'vitest';

import { allows, roleFromGroups } from './roles';

describe('roleFromGroups', () => {
  it('maps the admin group to admin, even with the member group too', () => {
    expect(roleFromGroups(['gust-member', 'gust-admin'], 'gust-admin', 'gust-member')).toBe('admin');
  });
  it('maps the member group to member', () => {
    expect(roleFromGroups(['staff', 'gust-member'], 'gust-admin', 'gust-member')).toBe('member');
  });
  it('refuses anyone in neither group', () => {
    expect(roleFromGroups(['staff'], 'gust-admin', 'gust-member')).toBeNull();
    expect(roleFromGroups([], 'gust-admin', 'gust-member')).toBeNull();
    expect(roleFromGroups(undefined, 'gust-admin', 'gust-member')).toBeNull();
    expect(roleFromGroups('gust-admin', 'gust-admin', 'gust-member')).toBeNull();
  });
});

describe('allows', () => {
  it('lets members read and only admins change', () => {
    expect(allows('member')).toBe(true);
    expect(allows('member', 'member')).toBe(true);
    expect(allows('member', 'admin')).toBe(false);
    expect(allows('admin', 'admin')).toBe(true);
  });
});
