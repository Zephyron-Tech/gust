import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { AdminOnly } from '@/components/AdminOnly';
import { DataBrowser } from '@/components/DataBrowser';
import { currentUser } from '@/lib/auth';
import { lookupDatabase } from '@/lib/databases-db';

export const metadata = { title: 'Data' };
export const dynamic = 'force-dynamic';

export default async function StorageDataPage({ params }: { params: Promise<{ slug: string; name: string }> }) {
  const { slug, name } = await params;
  const [row, user] = await Promise.all([lookupDatabase(slug, name), headers().then(currentUser)]);
  if (row?.kind !== 'postgres') notFound();
  if (user?.role !== 'admin') return <AdminOnly what="the rows of this database" />;
  if (row.state !== 'ready') return <p className="text-[14.5px] text-fg-3">The database is not ready yet.</p>;
  return <DataBrowser slug={slug} name={name} />;
}
