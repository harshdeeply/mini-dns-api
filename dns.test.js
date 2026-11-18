import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { api } from './server.js';
import { openStore } from './records.js';

const address = (hostname, value = '192.0.2.1') => ({ hostname, type: 'A', value });
const alias = (hostname, value) => ({ hostname, type: 'CNAME', value });
function fixture(t) {
  let time = 0;
  const store = openStore(':memory:', () => time);
  t.after(() => store.close());
  return { store, tick: ms => { time += ms; } };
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
  const worker = new Worker(new URL('./cleanup.js', import.meta.url), { workerData: { file, interval: 20 } });
  try {
    const count = db.prepare('SELECT count(*) AS total FROM records');
    for (let i = 0; i < 200 && count.get().total > 1; i++) await sleep(10);
    assert.equal(count.get().total, 1);
    assert.equal(db.prepare('SELECT hostname FROM records').get().hostname, 'live');
  } finally {
    const done = once(worker, 'exit');
    worker.postMessage('stop');
    await done;
    db.close();
  }
});

test('HTTP contract for all four endpoints and invalid requests', async t => {
  const { store } = fixture(t);
  const server = api(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/dns';
  const post = body => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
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
