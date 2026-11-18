import { createServer, type IncomingMessage } from 'node:http';
import { Worker } from 'node:worker_threads';
import { ApiError, openStore } from './records.ts';

import { readTargets, startHealth } from './health.ts';
import { createQueryLog } from './query-log.ts';

async function body(req: IncomingMessage, limit = 16384): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new ApiError(415, 'Use application/json.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, 'JSON body exceeds ' + limit + ' bytes.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new ApiError(400, 'Invalid JSON.'); }
}

function singleParameter(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  if (values.length !== 1) throw new ApiError(400, 'Expected exactly one ' + key + ' parameter.');
  return values[0];
}

export function api(store: ReturnType<typeof openStore>, queryLog?: Pick<ReturnType<typeof createQueryLog>, 'record'>) {
  return createServer(async (req, res) => {
    try {
      if (!req.url || !URL.canParse(req.url, 'http://localhost')) throw new ApiError(400, 'Invalid request target.');
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/dns/bulk/import' || url.pathname === '/api/dns/bulk/export') {
        const importing = url.pathname.endsWith('/import');
        const method = importing ? 'POST' : 'GET';
        if (req.method !== method) {
          res.setHeader('Allow', method);
          throw new ApiError(405, 'Unsupported method.');
        }
        const result = importing ? store.importRecords(await body(req, 1048576)) :
          store.exportRecords(url.searchParams.get('after') ?? '0');
        res.writeHead(importing ? 201 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const match = /^\/api\/dns(?:\/([^/]+)(\/records)?)?$/.exec(url.pathname);
      if (!match) throw new ApiError(404, 'Unknown endpoint.');
      let name;
      try { name = match[1] && decodeURIComponent(match[1]); }
      catch { throw new ApiError(400, 'Invalid hostname encoding.'); }
      const allowed = !name ? ['POST'] : match[2] ? ['GET'] : ['GET', 'DELETE'];
      if (!allowed.includes(req.method ?? '')) {
        res.setHeader('Allow', allowed.join(', '));
        throw new ApiError(405, 'Unsupported method.');
      }
      if (req.method === 'GET' && !match[2] && queryLog)
        res.once('finish', () => queryLog.record(name.slice(0, 254), res.statusCode));
      let result;
      let status = 200;
      if (req.method === 'POST') {
        result = store.add(await body(req));
        status = 201;
      } else if (req.method === 'DELETE') {
        store.remove(name, singleParameter(url.searchParams, 'type'), singleParameter(url.searchParams, 'value'));
        status = 204;
      } else {
        result = match[2] ? store.list(name) : store.resolve(name);
      }
      res.writeHead(status, result ? { 'Content-Type': 'application/json' } : {});
      res.end(JSON.stringify(result));
    } catch (err) {
      // Extended SQLite result codes keep the primary code in the low byte.
      if (err instanceof Error && 'code' in err && err.code === 'ERR_SQLITE_ERROR' &&
          'errcode' in err && typeof err.errcode === 'number' && (err.errcode & 0xff) === 5) {
        res.setHeader('Retry-After', '1');
        err = new ApiError(503, 'Database busy. Retry shortly.');
      }
      if (!(err instanceof ApiError)) console.error(err);
      res.writeHead(err instanceof ApiError ? err.status : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof ApiError ? err.message : 'Internal server error.' }));
    }
  });
}

if (import.meta.main) {
  const file = process.env.DNS_DB || 'dns.sqlite';
  if (file === ':memory:') {
    console.error('DNS_DB must be a writable file shared with the TTL worker.');
    process.exit(1);
  }
  const health = startHealth(readTargets(process.env.DNS_HEALTH_TARGETS));
  const store = openStore(file, Date.now, health.isAvailable);
  const queryLog = createQueryLog(process.env.DNS_QUERY_LOG || 'dns-queries.log');
  const worker = new Worker(new URL('./cleanup.ts', import.meta.url), { workerData: { file, interval: 30000 } });
  const server = api(store, queryLog);
  server.listen(Number(process.env.PORT || 3000), '127.0.0.1');
  function stop() {
    health.stop();
    server.close(async () => { store.close(); worker.postMessage('stop'); await queryLog.close(); });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
