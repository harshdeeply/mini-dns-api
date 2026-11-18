import { isIPv4 } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const recordFields = new Set(['hostname', 'type', 'value', 'ttl']);

type Hostname = string & { readonly __hostname: unique symbol };
type IPv4 = string & { readonly __ipv4: unique symbol };
type DnsRecord = { type: 'A'; value: IPv4 } | { type: 'CNAME'; value: Hostname };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hostname(value: unknown): Hostname {
  const name = typeof value === 'string' ? value.replace(/\.$/, '') : '';
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (name.length > 253 || !name.split('.').every(part => label.test(part)) || isIPv4(name))
    throw new ApiError(400, 'Expected a DNS hostname with valid ASCII labels.');
  return name.toLowerCase() as Hostname;
}

function parseRecord(type: unknown, value: unknown): DnsRecord {
  if (type === 'CNAME') return { type, value: hostname(value) };
  if (type !== 'A') throw new ApiError(400, 'Type must be A or CNAME.');
  if (typeof value !== 'string' || !isIPv4(value)) throw new ApiError(400, 'Expected a dotted-decimal IPv4 address.');
  return { type, value: value as IPv4 };
}

export function openStore(file: string, now = Date.now, isAvailable: (ip: string) => boolean = () => true) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS records (
      hostname TEXT NOT NULL, type TEXT NOT NULL, value TEXT NOT NULL,
      created INTEGER NOT NULL, expires INTEGER, PRIMARY KEY(hostname,type,value)
    );
    CREATE INDEX IF NOT EXISTS expiry ON records(expires) WHERE expires IS NOT NULL;
    PRAGMA busy_timeout=0;`);
  const active = db.prepare('SELECT type,value FROM records WHERE hostname=? AND (expires IS NULL OR expires>?) ORDER BY value');
  function transaction<T>(mode: 'IMMEDIATE' | 'DEFERRED', run: (time: number) => T): T {
    db.exec('BEGIN ' + mode);
    try {
      const result = run(now());
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  function walk(start: Hostname, time: number, seen = new Set<Hostname>()) {
    let current = start;
    let pointsTo: Hostname | undefined;
    while (!seen.has(current)) {
      seen.add(current);
      const rows = active.all(current, time) as DnsRecord[];
      if (rows[0]?.type !== 'CNAME') return { rows, pointsTo, current };
      current = rows[0].value;
      pointsTo ??= current;
    }
    throw new ApiError(409, 'CNAME chain would contain a cycle.');
  }
  function insert(input: unknown, time: number, importing = false) {
    if (!isObject(input)) throw new ApiError(400, 'Expected a JSON object.');
    for (const field of Object.keys(input)) {
      if (!recordFields.has(field) && !(importing && field === 'expiresAt')) throw new ApiError(400, 'Unknown record field: ' + field);
    }
    const name = hostname(input.hostname);
    const { ttl } = input;
    const record = parseRecord(input.type, input.value);
    const { type, value } = record;
    if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > 2147483647)) throw new ApiError(400, 'ttl must be an integer from 1 to 2147483647 seconds.');
    let expires = ttl === undefined ? null : time + ttl * 1000;
    if (importing && 'expiresAt' in input) {
      if (ttl !== undefined || typeof input.expiresAt !== 'number' || !Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0)
        throw new ApiError(400, 'expiresAt must be a Unix millisecond timestamp and cannot accompany ttl.');
      expires = input.expiresAt;
      if (expires <= time) return null;
    }
    db.prepare('DELETE FROM records WHERE hostname=? AND expires<=?').run(name, time);
    const rows = active.all(name, time);
    if (rows.some(row => row.type === type && row.value === value)) throw new ApiError(409, 'Record already exists.');
    if (rows.length && (type === 'CNAME' || rows[0].type === 'CNAME')) throw new ApiError(409, 'CNAME must be the only record at its hostname.');
    if (type === 'CNAME') walk(value, time, new Set([name]));
    db.prepare('INSERT INTO records VALUES(?,?,?,?,?)').run(name, type, value, time, expires);
    return { hostname: name, type, value, createdAt: new Date(time).toISOString() };
  }
  return {
    close: () => db.close(),
    list(rawName: string) {
      const name = hostname(rawName);
      const records = active.all(name, now()) as DnsRecord[];
      if (!records.length) throw new ApiError(404, 'No active records for ' + name);
      return { hostname: name, records };
    },
    resolve(rawName: string) {
      const name = hostname(rawName);
      return transaction('DEFERRED', time => {
        const { rows, pointsTo, current } = walk(name, time);
        if (!rows.length) throw new ApiError(404, 'No active records for ' + current);
        const resolvedIps = rows.map(row => row.value).filter(isAvailable);
        if (!resolvedIps.length) throw new ApiError(503, 'All addresses for ' + current + ' are unhealthy.');
        return { hostname: name, resolvedIps, recordType: pointsTo ? 'CNAME' : 'A', ...(pointsTo && { pointsTo }) };
      });
    },
    add(input: unknown) {
      return transaction('IMMEDIATE', time => insert(input, time));
    },
    importRecords(input: unknown) {
      if (!isObject(input) || !Array.isArray(input.records) || input.records.length > 1000)
        throw new ApiError(400, 'Expected a records array with at most 1000 entries.');
      const records: unknown[] = input.records;
      return transaction('IMMEDIATE', time => {
        let imported = 0;
        for (const [index, record] of records.entries()) {
          try {
            if (insert(record, time, true)) imported++;
          } catch (err) {
            if (err instanceof ApiError) throw new ApiError(err.status, 'records[' + index + ']: ' + err.message);
            throw err;
          }
        }
        return { imported, expired: records.length - imported };
      });
    },
    exportRecords(after: string) {
      if (!/^(0|[1-9][0-9]*)$/.test(after) || !Number.isSafeInteger(Number(after)))
        throw new ApiError(400, 'after must be a nonnegative integer cursor.');
      const rows = db.prepare(`SELECT rowid AS cursor,hostname,type,value,expires FROM records
        WHERE rowid>? AND (expires IS NULL OR expires>?) ORDER BY rowid LIMIT 1001`).all(Number(after), now()) as Array<DnsRecord & { cursor: number; hostname: Hostname; expires: number | null }>;
      const page = rows.slice(0, 1000);
      const records = page.map(({ hostname, type, value, expires }) =>
        expires === null ? { hostname, type, value } : { hostname, type, value, expiresAt: expires });
      return { records, next: rows.length > 1000 ? page[page.length - 1].cursor : null };
    },
    remove(rawName: string, rawType: unknown, rawValue: unknown) {
      const name = hostname(rawName);
      const { type, value } = parseRecord(rawType, rawValue);
      transaction('IMMEDIATE', time => {
        const result = db.prepare('DELETE FROM records WHERE hostname=? AND type=? AND value=? AND (expires IS NULL OR expires>?)').run(name, type, value, time);
        if (!result.changes) throw new ApiError(404, 'Record does not exist.');
      });
    }
  };
}
