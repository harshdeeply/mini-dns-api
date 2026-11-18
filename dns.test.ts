import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { get } from 'node:http';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { api } from './server.ts';
import { openStore } from './records.ts';

const address = (hostname: string, value = '192.0.2.1') => ({ hostname, type: 'A', value });
const alias = (hostname: string, value: string) => ({ hostname, type: 'CNAME', value });
function fixture(t: TestContext) {
  let time = 0;
  const store = openStore(':memory:', () => time);
  t.after(() => store.close());
  return { store, tick: (ms: number) => { time += ms; } };
}

test('resolves a chain and deletes one address without disturbing its siblings', t => {
  const { store } = fixture(t);
  store.add(alias('one', 'TWO.'));
  store.add(alias('two', 'three'));
  assert.throws(() => store.resolve('one'), { status: 404 });
  store.add(address('three'));
  store.add(address('THREE.', '192.0.2.2'));
  assert.deepEqual(store.resolve('ONE.'), { hostname: 'one', recordType: 'CNAME', pointsTo: 'two', resolvedIps: ['192.0.2.1', '192.0.2.2'] });
  store.remove('three', 'A', '192.0.2.1');
  assert.deepEqual(store.resolve('one').resolvedIps, ['192.0.2.2']);
  assert.throws(() => store.remove('three', 'A', '192.0.2.1'), { status: 404 });
});

test('rejects duplicates, conflicts in either direction and cycles atomically', t => {
  const { store } = fixture(t);
  store.add(address('a'));
  store.add(alias('b', 'c'));
  store.add(alias('c', 'd'));
  for (const record of [address('A.'), alias('a', 'b'), address('b'), alias('b', 'D'), alias('d', 'B.'), alias('e', 'e')])
    assert.throws(() => store.add(record), { status: 409 });
  store.add(address('d'));
  assert.deepEqual(store.resolve('b').resolvedIps, ['192.0.2.1']);
});

test('rejects malformed hostnames, addresses, record types and TTLs', t => {
  const { store } = fixture(t);
  for (const record of [null, [], {}, address('-a'), address('x..y'), address('x'.repeat(64)), address('ok', '1.2.3.256'), alias('ok','bad name'), { ...address('ok'), type: 'TXT' }, ...[0,1.5,'5',2147483648].map(ttl => ({ ...address('ok'), ttl }))])
    assert.throws(() => store.add(record), { status: 400 });
});

test('expiry takes effect at the exact boundary before cleanup and allows replacement', t => {
  const { store, tick } = fixture(t);
  store.add({ ...address('a'), ttl: 1 });
  store.add(alias('b', 'a'));
  tick(999);
  assert.equal(store.resolve('b').resolvedIps.length, 1);
  tick(1);
  assert.throws(() => store.resolve('b'), { status: 404 });
  assert.throws(() => store.list('a'), { status: 404 });
  assert.throws(() => store.remove('a', 'A', '192.0.2.1'), { status: 404 });
  store.add(address('a'));
  assert.equal(store.list('a').records.length, 1);
});

test('background worker physically removes expired rows and preserves durable live rows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mini-dns-'));
  const file = join(dir, 'test.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(file, () => 0);
  store.add({ ...address('old'), ttl: 1 });
  store.add(address('live'));
  store.close();
  const db = new DatabaseSync(file);
  const worker = new Worker(new URL('./cleanup.ts', import.meta.url), { workerData: { file, interval: 20 } });
  try {
    const count = db.prepare('SELECT count(*) AS total FROM records');
    for (let i = 0; i < 200 && Number(count.get()?.total) > 1; i++) await sleep(10);
    assert.equal(Number(count.get()?.total), 1);
    assert.equal(db.prepare('SELECT hostname FROM records').get()?.hostname, 'live');
  } finally {
    const done = once(worker, 'exit');
    worker.postMessage('stop');
    await done;
    db.close();
  }
});

async function listen(t: TestContext, store: ReturnType<typeof openStore>) {
  const server = api(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/dns';
}

test('HTTP contract for all four endpoints and invalid requests', async t => {
  const { store } = fixture(t);
  const url = await listen(t, store);
  const post = (body: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const json = JSON.stringify(address('example.com'));
  const concurrent = await Promise.all([post(json), post(json)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [201, 409]);
  assert.equal((await (await fetch(url + '/example.com')).json()).recordType, 'A');
  assert.deepEqual((await (await fetch(url + '/example.com/records')).json()).records, [{ type: 'A', value: '192.0.2.1' }]);
  assert.equal((await fetch(url + '/example.com?type=A&value=192.0.2.1', { method: 'DELETE' })).status, 204);
  assert.equal((await fetch(url + '/example.com')).status, 404);
  assert.equal((await post('{')).status, 400);
  assert.equal((await fetch(url, { method: 'POST' })).status, 415);
  assert.equal((await fetch(url)).status, 405);
});

test('rejects an unknown TTL field without creating a permanent record', async t => {
  const { store } = fixture(t);
  const url = await listen(t, store);
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...address('example.test'), TTL: 1 })
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Unknown record field: TTL/);
  assert.equal((await fetch(url + '/example.test')).status, 404);
});

test('missing or repeated DELETE parameters leave both addresses intact', async t => {
  const { store } = fixture(t);
  store.add(address('multi'));
  store.add(address('multi', '192.0.2.2'));
  const url = await listen(t, store);
  for (const query of ['type=A', 'value=192.0.2.1', 'type=A&type=CNAME&value=192.0.2.1', 'type=A&value=192.0.2.1&value=192.0.2.2']) {
    assert.equal((await fetch(url + '/multi?' + query, { method: 'DELETE' })).status, 400);
  }
  assert.deepEqual(store.resolve('multi').resolvedIps, ['192.0.2.1', '192.0.2.2']);
});

test('a malformed raw request target returns a JSON client error', async t => {
  const { store } = fixture(t);
  const url = new URL(await listen(t, store));
  const request = get({ hostname: url.hostname, port: url.port, path: '//[' });
  const [response] = await once(request, 'response');
  assert.equal(response.statusCode, 400);
  let body = '';
  for await (const chunk of response) body += chunk;
  assert.deepEqual(JSON.parse(body), { error: 'Invalid request target.' });
});

test('API refuses an in-memory database at startup with a configuration error', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./server.ts', import.meta.url))], {
    env: { ...process.env, DNS_DB: ':memory:', PORT: '0' }, encoding: 'utf8', timeout: 5000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DNS_DB must be a writable file/);
});

test('a competing writer leaves reads responsive and DELETE checks expiry after acquiring the lock', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mini-dns-lock-'));
  const file = join(dir, 'test.sqlite');
  let time = 0;
  let samples = 0;
  const store = openStore(file, () => { samples++; return time; });
  const locker = new DatabaseSync(file);
  t.after(() => {
    locker.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = await listen(t, store);
  store.add(address('live'));
  store.add({ ...address('short'), ttl: 1 });
  locker.exec('BEGIN IMMEDIATE');
  const before = samples;
  const target = url + '/short?type=A&value=192.0.2.1';
  const start = performance.now();
  const [remove, write, read] = await Promise.all([
    fetch(target, { method: 'DELETE' }),
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(address('later')) }),
    fetch(url + '/live')
  ]);
  assert.ok(performance.now() - start < 1500, 'requests should finish well before the old three-second lock timeout');
  for (const response of [remove, write]) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
  }
  assert.equal(read.status, 200);
  assert.equal(samples - before, 1, 'only the successful read should sample the clock');
  time = 1000;
  locker.exec('COMMIT');
  assert.equal((await fetch(target, { method: 'DELETE' })).status, 404);
  store.add(address('later'));
});
