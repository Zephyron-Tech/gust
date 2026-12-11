import { headers } from 'next/headers';

import { AdminOnly } from '@/components/AdminOnly';
import { currentUser } from '@/lib/auth';
import { LogsView } from './logs-view';

export default async function LogsPage({ params }: { params: Promise<{ slug: string; service: string }> }) {
  const [{ slug, service }, user] = await Promise.all([params, headers().then(currentUser)]);
  if (user?.role !== 'admin') return <AdminOnly what="container logs" />;
  return <LogsView slug={slug} service={service} />;
}
