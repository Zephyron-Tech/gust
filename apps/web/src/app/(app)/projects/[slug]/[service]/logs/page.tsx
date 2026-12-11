import { LogsView } from './logs-view';

export default async function LogsPage({ params }: { params: Promise<{ slug: string; service: string }> }) {
  const { slug, service } = await params;
  return <LogsView slug={slug} service={service} />;
}
