/** Imported first by the eval runner: isolated throwaway database + quiet console. */
import { rmSync } from 'node:fs';
process.env.CLAWD_QUIET_CONSOLE = '1';
process.env.DATABASE_PATH = './data/eval.db';
for (const f of ['./data/eval.db', './data/eval.db-wal', './data/eval.db-shm']) rmSync(f, { force: true });
export {};
