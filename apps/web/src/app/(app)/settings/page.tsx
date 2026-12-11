import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { LocalTime } from '@/components/LocalTime';
import { UpdatePanel } from '@/components/UpdatePanel';
import { PageHead, Panel } from '@/components/ui';
import { auth, currentUser } from '@/lib/auth';
import { wildcardAddresses } from '@/lib/dns-check';
import { readLastBackup, readRegistryKeep, readServerFacts } from '@/lib/host-files';
import {
  authentikValue,
  backupSizeKb,
  breakGlassValue,
  discordValue,
  githubAppValue,
  heartbeatValue,
  imageCleanupValue,
  NOT_SET,
  registryValue,
  rolesValue,
  serverFactsValue,
  wildcardDnsValue,
} from '@/lib/integrations';
import { serverIp } from '@/lib/public-url';
import { listActiveSessions } from '@/lib/sessions-db';
import { SessionsPanel } from './SessionsPanel';

export const metadata = { title: 'Settings' };

// Read at request time: the values come from the environment and the backup record.
export const dynamic = 'force-dynamic';

// Each value is read from configuration. `-` means it is not set up here, or
// the feature does not exist yet (no code behind it).
export default async function SettingsPage() {
  const env = process.env;
  const lastBackup = await readLastBackup();
  const facts = await readServerFacts();
  const wildcard = env.GUST_DOMAIN ? await wildcardAddresses(env.GUST_DOMAIN) : null;
  const registryKeep = await readRegistryKeep();
  const h = await headers();
  const me = await currentUser(h);
  // Sessions are listed for admins only; the API behind the panel checks the role again.
  const sessions = me?.role === 'admin' ? await listActiveSessions() : null;
  const currentId = sessions ? ((await auth.api.getSession({ headers: h }))?.session.id ?? null) : null;

  const gustRows: [string, string][] = [
    ['Server', serverFactsValue(facts)],
    ['Address', `${env.GUST_DOMAIN ?? NOT_SET} · ${serverIp() ?? NOT_SET}`],
  ];

  const backupRow: ReactNode = lastBackup ? (
    <>
      Last <LocalTime iso={lastBackup.at} /> · {backupSizeKb(lastBackup.bytes)} KB · on this server only
    </>
  ) : (
    'No backup yet · on this server only'
  );

  const sections: { title: string; rows: [string, ReactNode][] }[] = [
    {
      title: 'Sign-in',
      rows: [
        ['Provider', authentikValue(env.AUTHENTIK_ISSUER)],
        ['Break-glass account', breakGlassValue(env.BREAK_GLASS_EMAIL)],
        ['Roles', rolesValue(env.GUST_ADMIN_GROUP)],
      ],
    },
    {
      title: 'Integrations',
      rows: [
        ['GitHub App', githubAppValue(env.GITHUB_APP_ID, env.GITHUB_APP_KEY_SET === 'yes', env.GITHUB_ALLOWED_OWNERS)],
        ['Wildcard DNS', wildcardDnsValue(env.GUST_DOMAIN, serverIp(), wildcard)],
        ['Registry', registryValue(env.REGISTRY_DOMAIN)],
      ],
    },
    {
      title: 'Alerts and backups',
      rows: [
        ['Push', NOT_SET],
        ['Discord', discordValue(env.DISCORD_SET === 'yes')],
        ['Heartbeat', heartbeatValue(env.HEARTBEAT_SET === 'yes')],
        ['Backups', backupRow],
        ['Image cleanup', imageCleanupValue(registryKeep)],
      ],
    },
  ];

  return (
    <div className="view-in space-y-7">
      <PageHead title="Settings" />
      <div className="grid min-w-0 max-w-4xl grid-cols-[minmax(0,1fr)] gap-4">
        <UpdatePanel rows={gustRows} />
        {sections.map((s) => (
          <Panel key={s.title} className="p-6">
            <h2 className="mb-4 font-display text-[17px]">{s.title}</h2>
            <dl className="grid grid-cols-[200px_1fr] gap-x-8 gap-y-3 text-[14.5px]">
              {s.rows.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-fg-3">{k}</dt>
                  <dd className="text-fg-2">{v}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        ))}
        {sessions && <SessionsPanel sessions={sessions} currentId={currentId} />}
      </div>
    </div>
  );
}
