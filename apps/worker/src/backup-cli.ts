// One-off: the project databases part of the nightly backup. `gust backup nightly` runs it
// in the worker container (infra/prod/lib/backup.sh); the exit code says whether every
// ready database was dumped. Not scheduled here: the host timer is the only schedule.
import { pool } from '@gust/db';

import { backupAll } from './databases';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

let code = 0;
try {
  const failed = await backupAll(log);
  if (failed.length > 0) {
    log(`dumps failed: ${failed.join(', ')}`);
    code = 1;
  }
} catch (e) {
  log(`project database backup crashed: ${(e as Error).message}`);
  code = 1;
}
await pool.end().catch(() => {});
process.exit(code);
