// What a member sees on a page whose data only admins may read (docs/security.md).
export function AdminOnly({ what }: { what: string }) {
  return <p className="text-[14.5px] text-fg-3">Only admins can see {what}. Ask an admin if you need them.</p>;
}
