import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHealth, readTargets } from './health.ts';
import { createQueryLog } from './query-log.ts';
import { openStore } from './records.ts';
import { api } from './server.ts';

async function listen(t: TestContext, server: ReturnType<typeof api>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

test('bulk HTTP round trip preserves TTL and rolls back a cyclic or duplicate batch', async t => {
  let now = 10000;
  const source = openStore(':memory:', () => now);
  const dest = openStore(':memory:', () => now);
  t.after(() => { source.close(); dest.close(); });
  const src = 'http://127.0.0.1:' + await listen(t, api(source)) + '/api/dns/bulk';
  const dst = 'http://127.0.0.1:' + await listen(t, api(dest)) + '/api/dns/bulk';
  const post = (base: string, records: unknown[]) => fetch(base + '/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records }) });
  const cname = (hostname: string, value: string) => ({ hostname, value, type: 'CNAME' });
  assert.equal((await post(src, [cname('alias', 'target'), { hostname: 'target', type: 'A', value: '127.0.0.1', ttl: 1 }])).status, 201);
  const page = await (await fetch(src + '/export')).json();
  assert.equal(page.next, null);
  now += 500;
  assert.deepEqual(await (await post(dst, page.records)).json(), { imported: 2, expired: 0 });
  assert.deepEqual(dest.resolve('alias').resolvedIps, ['127.0.0.1']);
  for (const batch of [[cname('x','y'), cname('y','x')], [cname('x','y'), page.records[0]]]) {
    assert.equal((await post(dst, batch)).status, 409);
    assert.throws(() => dest.list('x'), { status: 404 });
  }
  now += 500;
  assert.throws(() => dest.resolve('alias'), { status: 404 });
  assert.deepEqual(await (await post(dst, [page.records[1]])).json(), { imported: 0, expired: 1 });
  assert.equal((await fetch(src + '/export?after=bad')).status, 400);
});

test('export pages cover 1001 records without overlap', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const rows = Array.from({ length: 1001 }, (_, i) => ({ type: 'A', hostname: 'h' + i, value: '192.0.2.1' }));
  assert.throws(() => store.importRecords({ records: rows }), { status: 400 });
  store.importRecords({ records: rows.slice(0, 1000) });
  store.add(rows[1000]);
  const first = store.exportRecords('0');
  const last = store.exportRecords(String(first.next));
  assert.deepEqual([...first.records, ...last.records], rows);
  assert.equal(last.next, null);
});

test('TCP probe failure removes an address from alias resolution and recovery restores it', async t => {
  const listener = createServer(socket => socket.end());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  t.after(() => listener.listening && new Promise<void>(resolve => listener.close(() => resolve())));
  const health = startHealth(readTargets(JSON.stringify({ '127.0.0.1': port })), undefined, 10);
  t.after(() => health.stop());
  const store = openStore(':memory:', Date.now, health.isAvailable);
  t.after(() => store.close());
  for (const value of ['127.0.0.1', '127.0.0.2']) store.add({ hostname: 'pool', type: 'A', value });
  store.add({ hostname: 'alias', type: 'CNAME', value: 'pool' });
  async function waitFor(expected: boolean) {
    for (let i = 0; i < 200 && health.isAvailable('127.0.0.1') !== expected; i++) await sleep(10);
    assert.equal(health.isAvailable('127.0.0.1'), expected);
  }
  await waitFor(false);
  assert.deepEqual(store.resolve('alias').resolvedIps, ['127.0.0.2']);
  assert.equal(store.list('pool').records.length, 2);
  store.remove('pool', 'A', '127.0.0.2');
  assert.throws(() => store.resolve('alias'), { status: 503 });
  listener.listen(port, '127.0.0.1');
  await once(listener, 'listening');
  await waitFor(true);
  assert.deepEqual(store.resolve('alias').resolvedIps, ['127.0.0.1']);
});

test('resolution completes while log storage is blocked and graceful close drains queued queries', async t => {
  const output: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const log = createQueryLog('unused', async (_, text) => { await gate; output.push(text); });
  const store = openStore(':memory:');
  t.after(() => store.close());
  const url = 'http://127.0.0.1:' + await listen(t, api(store, log)) + '/api/dns';
  try {
    for (let i = 0; i < 128; i++) log.record('seed', 200);
    store.add({ type: 'A', hostname: 'ok', value: '192.0.2.1' });
    for (const [name, status] of [['ok', 200], ['absent', 404]]) {
      assert.equal((await fetch(url + '/' + name, { signal: AbortSignal.timeout(2000) })).status, status);
    }
    await fetch(url + '/ok/records');
    assert.equal(output.length, 0);
  } finally {
    release();
    await log.close();
  }
  const events = output.join('').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 130);
  assert.deepEqual(events.slice(-2).map(({ hostname, status }) => [hostname, status]), [['ok',200], ['absent',404]]);
});
