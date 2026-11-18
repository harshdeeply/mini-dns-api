import { isIPv4 } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const recordFields = new Set(['hostname', 'type', 'value', 'ttl']);

function hostname(value) {
  const name = typeof value === 'string' ? value.replace(/\.$/, '') : '';
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (name.length > 253 || !name.split('.').every(part => label.test(part)) || isIPv4(name))
    throw new ApiError(400, 'Expected a DNS hostname with valid ASCII labels.');
  return name.toLowerCase();
}

function recordValue(type, value) {
  if (type === 'CNAME') return hostname(value);
  if (type !== 'A') throw new ApiError(400, 'Type must be A or CNAME.');
  if (typeof value !== 'string' || !isIPv4(value)) throw new ApiError(400, 'Expected a dotted-decimal IPv4 address.');
  return value;
}

export function openStore(file, now = Date.now) {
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
  function transaction(mode, run) {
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
  function walk(start, time, seen = new Set()) {
    let current = start;
    let pointsTo;
    while (!seen.has(current)) {
      seen.add(current);
      const rows = active.all(current, time);
      if (rows[0]?.type !== 'CNAME') return { rows, pointsTo, current };
      current = rows[0].value;
      pointsTo ??= current;
    }
    throw new ApiError(409, 'CNAME chain would contain a cycle.');
  }
  return {
    close: () => db.close(),
    list(name) {
      name = hostname(name);
      const records = active.all(name, now());
      if (!records.length) throw new ApiError(404, 'No active records for ' + name);
      return { hostname: name, records };
    },
    resolve(name) {
      name = hostname(name);
      return transaction('DEFERRED', time => {
        const { rows, pointsTo, current } = walk(name, time);
        if (!rows.length) throw new ApiError(404, 'No active records for ' + current);
        return { hostname: name, resolvedIps: rows.map(row => row.value), recordType: pointsTo ? 'CNAME' : 'A', ...(pointsTo && { pointsTo }) };
      });
    },
    add(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'Expected a JSON object.');
      for (const field of Object.keys(input)) {
        if (!recordFields.has(field)) throw new ApiError(400, 'Unknown record field: ' + field);
      }
      const name = hostname(input.hostname);
      const { type, ttl } = input;
      const value = recordValue(type, input.value);
      if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 2147483647)) throw new ApiError(400, 'ttl must be an integer from 1 to 2147483647 seconds.');
      return transaction('IMMEDIATE', time => {
        db.prepare('DELETE FROM records WHERE hostname=? AND expires<=?').run(name, time);
        const rows = active.all(name, time);
        if (rows.some(row => row.type === type && row.value === value)) throw new ApiError(409, 'Record already exists.');
        if (rows.length && (type === 'CNAME' || rows[0].type === 'CNAME')) throw new ApiError(409, 'CNAME must be the only record at its hostname.');
        if (type === 'CNAME') walk(value, time, new Set([name]));
        db.prepare('INSERT INTO records VALUES(?,?,?,?,?)').run(name, type, value, time, ttl === undefined ? null : time + ttl * 1000);
        return { hostname: name, type, value, createdAt: new Date(time).toISOString() };
      });
    },
    remove(name, type, value) {
      name = hostname(name);
      value = recordValue(type, value);
      transaction('IMMEDIATE', time => {
        const result = db.prepare('DELETE FROM records WHERE hostname=? AND type=? AND value=? AND (expires IS NULL OR expires>?)').run(name, type, value, time);
        if (!result.changes) throw new ApiError(404, 'Record does not exist.');
      });
    }
  };
}
