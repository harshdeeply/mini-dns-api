import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { api } from '../../server.ts';
import { openStore } from '../../records.ts';
import { createQueryLog } from '../../query-log.ts';
import { readTargets, startHealth } from '../../health.ts';

export const config = { includedFiles: ['./assets/cleanup.ts'] };
const dir = mkdtempSync(join(tmpdir(), 'dns-demo-'));
const file = join(dir, 'demo.sqlite');
const health = startHealth(readTargets(process.env.DNS_HEALTH_TARGETS));
const store = openStore(file, Date.now, health.isAvailable);
store.importRecords({ records: [
  { type: 'A', hostname: 'origin.demo.test', value: '192.0.2.10' },
  { type: 'A', hostname: 'origin.demo.test', value: '192.0.2.11' },
  { type: 'CNAME', hostname: 'www.demo.test', value: 'origin.demo.test' }
] });
const queries = createQueryLog(join(dir, 'queries.log'));
const worker = new Worker(new URL('./assets/cleanup.ts', import.meta.url), { workerData: { file, interval: 30000 } });
const server = api(store, queries);
server.once('close', async () => {
  health.stop();
  worker.postMessage('stop');
  await queries.close();
  store.close();
});
export default server;
