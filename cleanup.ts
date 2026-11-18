import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

if (!parentPort) throw new Error('TTL cleanup requires a worker thread.');
const channel = parentPort;
const { file, interval } = workerData as { file: string; interval: number };
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout=3000');
const purge = db.prepare(`DELETE FROM records WHERE rowid IN
  (SELECT rowid FROM records WHERE expires<=? ORDER BY expires LIMIT 256)`);
let timer: NodeJS.Timeout;
function sweep() {
  let delay = interval;
  try {
    const { changes } = purge.run(Date.now());
    if (changes === 256) delay = 10;
  } catch (err) {
    console.error('TTL cleanup failed, retrying next interval', err instanceof Error ? err.message : err);
  }
  timer = setTimeout(sweep, delay);
}
channel.once('message', () => {
  clearTimeout(timer);
  db.close();
  channel.close();
});
sweep();
