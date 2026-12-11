// The worker's one Alerter: state in alert_states, messages to Discord.
import { alertStates, db } from '@gust/db';

import { notifyDiscord } from '../notify';
import { Alerter, type AlertStore, type StoredAlert } from './alerts';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

const dbStore: AlertStore = {
  async load() {
    const rows = await db.select().from(alertStates);
    return rows.map((r) => ({ ...r, detail: (r.detail as Record<string, unknown> | null) ?? null }));
  },
  async save(a: StoredAlert) {
    const values = { firing: a.firing, since: a.since, notifiedAt: a.notifiedAt, message: a.message, detail: a.detail };
    await db
      .insert(alertStates)
      .values({ key: a.key, ...values })
      .onConflictDoUpdate({ target: alertStates.key, set: values });
  },
};

export const alerter = new Alerter(dbStore, (text) => notifyDiscord(text, log), log);

let loaded = false;
/** Loads the saved state before the first check uses it; tried again on the next call while Postgres is down. */
export async function alerterReady(): Promise<void> {
  if (!loaded) loaded = await alerter.init();
  else await alerter.flush();
}
