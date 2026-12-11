// Pure role logic, shared by sign-in and the periodic re-check (no server-only
// import, so it is unit tested).

export type Role = 'admin' | 'member';

export const ADMIN_GROUP = process.env.GUST_ADMIN_GROUP || 'gust-admin';
export const MEMBER_GROUP = process.env.GUST_MEMBER_GROUP || 'gust-member';

/**
 * The Gust role for a `groups` claim from Authentik: admin for the admin
 * group, member for the member group, null for anyone in neither (they may
 * not use Gust, even if the Authentik application lets them through).
 */
export function roleFromGroups(groups: unknown, adminGroup = ADMIN_GROUP, memberGroup = MEMBER_GROUP): Role | null {
  if (!Array.isArray(groups)) return null;
  if (groups.includes(adminGroup)) return 'admin';
  if (groups.includes(memberGroup)) return 'member';
  return null;
}

/** Whether a user with `have` may do what needs `need` (undefined: any signed-in user). */
export function allows(have: Role, need?: Role) {
  return need !== 'admin' || have === 'admin';
}
