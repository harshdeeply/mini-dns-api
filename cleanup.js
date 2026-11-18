import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout=3000');
const purge = db.prepare(`DELETE FROM records WHERE rowid IN
  (SELECT rowid FROM records WHERE expires<=? ORDER BY expires LIMIT 256)`);
let timer;
function sweep() {
  let delay = workerData.interval;
  try {
    const { changes } = purge.run(Date.now());
    if (changes === 256) delay = 10;
  } catch (err) {
    console.error('TTL cleanup failed, retrying next interval', err.message);
  }
  timer = setTimeout(sweep, delay);
}
parentPort.once('message', () => {
  clearTimeout(timer);
  db.close();
  parentPort.close();
});
sweep();
