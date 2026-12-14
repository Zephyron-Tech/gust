import { ObservedDetail } from './detail';

export const metadata = { title: 'Observed stack' };

export default async function ObservedStackPage({ params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  return <ObservedDetail name={decodeURIComponent(name)} />;
}
