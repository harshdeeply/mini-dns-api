import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { ApiError, openStore } from './records.js';

async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new ApiError(415, 'Use application/json.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw new ApiError(413, 'JSON body exceeds 16 KiB.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new ApiError(400, 'Invalid JSON.'); }
}

function singleParameter(params, key) {
  const values = params.getAll(key);
  if (values.length !== 1) throw new ApiError(400, 'Expected exactly one ' + key + ' parameter.');
  return values[0];
}

export function api(store) {
  return createServer(async (req, res) => {
    try {
      if (!URL.canParse(req.url, 'http://localhost')) throw new ApiError(400, 'Invalid request target.');
      const url = new URL(req.url, 'http://localhost');
      const match = /^\/api\/dns(?:\/([^/]+)(\/records)?)?$/.exec(url.pathname);
      if (!match) throw new ApiError(404, 'Unknown endpoint.');
      let name;
      try { name = match[1] && decodeURIComponent(match[1]); }
      catch { throw new ApiError(400, 'Invalid hostname encoding.'); }
      const allowed = !name ? ['POST'] : match[2] ? ['GET'] : ['GET', 'DELETE'];
      if (!allowed.includes(req.method)) {
        res.setHeader('Allow', allowed.join(', '));
        throw new ApiError(405, 'Unsupported method.');
      }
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
      if (err.code === 'ERR_SQLITE_ERROR' && (err.errcode & 0xff) === 5) {
        res.setHeader('Retry-After', '1');
        err = new ApiError(503, 'Database busy. Retry shortly.');
      }
      if (!(err instanceof ApiError)) console.error(err);
      res.writeHead(err.status ?? 500, { 'Content-Type': 'application/json' });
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
  const store = openStore(file);
  const worker = new Worker(new URL('./cleanup.js', import.meta.url), { workerData: { file, interval: 30000 } });
  const server = api(store);
  server.listen(Number(process.env.PORT || 3000), '127.0.0.1');
  function stop() {
    server.close(() => { store.close(); worker.postMessage('stop'); });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
