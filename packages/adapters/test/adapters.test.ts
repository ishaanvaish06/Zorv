import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresPersistenceAdapter,
  RedisPersistenceAdapter,
  SqlitePersistenceAdapter,
  type PersistenceAdapter,
  type PostgresClientLike,
  type RedisClientLike,
} from '../dist/index.js';

async function checkRoomManagement(adapter: PersistenceAdapter) {
  const data = new Uint8Array([1, 2]);
  const sortedRooms = async () => (await adapter.listRooms()).sort();

  for (const room of await adapter.listRooms()) {
    await adapter.deleteRoom(room);
  }
  assert.deepEqual(await adapter.listRooms(), []);

  await adapter.saveSnapshot('only-snapshot', data);
  await adapter.appendDelta('only:deltas', data);
  await adapter.appendDelta('only:deltas', data);
  await adapter.saveSnapshot('both', data);
  await adapter.appendDelta('both', data);
  assert.deepEqual(await sortedRooms(), ['both', 'only-snapshot', 'only:deltas']);

  await adapter.deleteRoom('unknown');
  assert.deepEqual(await sortedRooms(), ['both', 'only-snapshot', 'only:deltas']);

  await adapter.deleteRoom('both');
  assert.equal(await adapter.loadSnapshot('both'), null);
  assert.deepEqual(await adapter.getDeltasSince('both'), []);
  assert.deepEqual(await sortedRooms(), ['only-snapshot', 'only:deltas']);
  assert.deepEqual(await adapter.loadSnapshot('only-snapshot'), data);
  assert.deepEqual(await adapter.getDeltasSince('only:deltas'), [data, data]);

  const seq = await adapter.appendDelta('both', data);
  assert.deepEqual(await adapter.getDeltasSince('both', seq - 1), [data]);
  assert.deepEqual(await sortedRooms(), ['both', 'only-snapshot', 'only:deltas']);
}

test('SqlitePersistenceAdapter loadSnapshot, appendDelta, getDeltasSince, and saveSnapshot', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const adapter = new SqlitePersistenceAdapter(db);

  assert.equal(await adapter.loadSnapshot('room-a'), null);

  const d1 = new Uint8Array([1, 2, 3]);
  const d2 = new Uint8Array([4, 5, 6]);
  const seq1 = await adapter.appendDelta('room-a', d1);
  await adapter.appendDelta('room-a', d2);

  const all = await adapter.getDeltasSince('room-a', 0);
  assert.equal(all.length, 2);
  assert.deepEqual(all[0], d1);
  assert.deepEqual(all[1], d2);

  const since = await adapter.getDeltasSince('room-a', seq1);
  assert.equal(since.length, 1);
  assert.deepEqual(since[0], d2);

  const snap = new Uint8Array([9, 8, 7]);
  await adapter.saveSnapshot('room-a', snap);
  assert.deepEqual(await adapter.loadSnapshot('room-a'), snap);
  assert.equal((await adapter.getDeltasSince('room-a', 0)).length, 0);

  await checkRoomManagement(adapter);
});

test('RedisPersistenceAdapter roundtrip with in-memory Redis mock', async () => {
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const mockRedis: RedisClientLike = {
    async get(k) {
      return kv.get(k) ?? null;
    },
    async set(k, v) {
      kv.set(k, v);
      return 'OK';
    },
    async del(...keys) {
      for (const k of keys) {
        kv.delete(k);
        lists.delete(k);
      }
      return 1;
    },
    async rpush(k, ...vals) {
      const arr = lists.get(k) ?? [];
      arr.push(...vals);
      lists.set(k, arr);
      return arr.length;
    },
    async lrange(k, start, stop) {
      const arr = lists.get(k) ?? [];
      const end = stop < 0 ? arr.length + stop + 1 : stop + 1;
      return arr.slice(start, end);
    },
    // Two keys per page, and each page repeats the last key of the one before, as SCAN may do.
    async scan(cursor, _match, pattern) {
      const source = pattern.replace(/\\(.)|\*|[.+^${}()|]/g, (token, escaped) =>
        token === '*' ? '.*' : `\\${escaped ?? token}`,
      );
      const regex = new RegExp(`^${source}$`);
      const keys = [...kv.keys(), ...lists.keys()];
      const start = Number(cursor);
      const next = start + 2 < keys.length ? String(start + 2) : '0';
      const page = keys.slice(Math.max(0, start - 1), start + 2);
      return [next, page.filter((key) => regex.test(key))];
    },
  };

  const adapter = new RedisPersistenceAdapter(mockRedis);
  assert.equal(await adapter.ping(), true);
  assert.equal(kv.size, 0);
  assert.equal(lists.size, 0);
  assert.equal(await adapter.loadSnapshot('r1'), null);

  const d1 = new Uint8Array([10, 20]);
  const seq1 = await adapter.appendDelta('r1', d1);
  assert.equal(seq1, 1);
  const deltas = await adapter.getDeltasSince('r1', 0);
  assert.equal(deltas.length, 1);
  assert.deepEqual(deltas[0], d1);

  const snap = new Uint8Array([99, 100]);
  await adapter.saveSnapshot('r1', snap);
  assert.deepEqual(await adapter.loadSnapshot('r1'), snap);
  assert.equal((await adapter.getDeltasSince('r1', 0)).length, 0);

  const d2 = new Uint8Array([30, 40]);
  const seq2 = await adapter.appendDelta('r1', d2);
  assert.equal(seq2, 2);
  assert.deepEqual(await adapter.getDeltasSince('r1', seq1), [d2]);
  assert.deepEqual(await adapter.getDeltasSince('r1', seq2), []);

  await adapter.saveSnapshot('r1', new Uint8Array(0));
  assert.deepEqual(await adapter.loadSnapshot('r1'), new Uint8Array(0));

  await checkRoomManagement(adapter);

  const roomsBefore = (await adapter.listRooms()).sort();
  const globPrefix = new RedisPersistenceAdapter(mockRedis, 'app[1]*');
  const similarPrefix = new RedisPersistenceAdapter(mockRedis, 'app1');
  await globPrefix.appendDelta('mine', d1);
  await similarPrefix.appendDelta('theirs', d1);
  assert.deepEqual(await globPrefix.listRooms(), ['mine']);
  assert.deepEqual(await similarPrefix.listRooms(), ['theirs']);
  assert.deepEqual((await adapter.listRooms()).sort(), roomsBefore);

  const withoutScan = new RedisPersistenceAdapter({ ...mockRedis, scan: undefined });
  await assert.rejects(withoutScan.listRooms(), /scan support/);

  await globPrefix.saveSnapshot('mine', snap);
  await globPrefix.deleteRoom('mine');
  assert.deepEqual([...kv.keys(), ...lists.keys()].filter((k) => k.startsWith('app[1]*')), []);
});

test('PostgresPersistenceAdapter loadSnapshot, appendDelta, getDeltasSince, and saveSnapshot (mocked)', async () => {
  const snapshots = new Map<string, Buffer>();
  const deltas: Array<{ seq: number; roomId: string; data: Buffer }> = [];
  let nextSeq = 1;

  const client: PostgresClientLike = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const normalized = sql.trim();
      if (normalized.startsWith('CREATE TABLE') || normalized.startsWith('CREATE INDEX')) {
        return { rows: [] as T[] };
      }
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [] as T[] };
      }
      if (normalized.startsWith('SELECT data FROM zorv_snapshots')) {
        const data = snapshots.get(params[0] as string);
        return { rows: (data ? [{ data }] : []) as T[] };
      }
      if (normalized.startsWith('INSERT INTO zorv_snapshots')) {
        snapshots.set(params[0] as string, Buffer.from(params[1] as Buffer));
        return { rows: [] as T[] };
      }
      if (normalized.startsWith('DELETE FROM zorv_deltas')) {
        const roomId = params[0] as string;
        for (let i = deltas.length - 1; i >= 0; i -= 1) {
          if (deltas[i].roomId === roomId) {
            deltas.splice(i, 1);
          }
        }
        return { rows: [] as T[] };
      }
      if (normalized.startsWith('WITH deleted_deltas AS (DELETE FROM zorv_deltas WHERE room_id = $1)')) {
        const roomId = params[0] as string;
        snapshots.delete(roomId);
        deltas.splice(0, deltas.length, ...deltas.filter((d) => d.roomId !== roomId));
        return { rows: [] as T[] };
      }
      if (normalized.startsWith('SELECT room_id FROM zorv_snapshots UNION')) {
        const rooms = new Set([...snapshots.keys(), ...deltas.map((d) => d.roomId)]);
        return { rows: [...rooms].map((room_id) => ({ room_id })) as T[] };
      }
      if (normalized.startsWith('INSERT INTO zorv_deltas')) {
        const seq = nextSeq++;
        deltas.push({ seq, roomId: params[0] as string, data: Buffer.from(params[1] as Buffer) });
        return { rows: [{ seq }] as T[] };
      }
      if (normalized.startsWith('SELECT data FROM zorv_deltas')) {
        const roomId = params[0] as string;
        const seq = params[1] as number;
        const rows = deltas
          .filter((d) => d.roomId === roomId && d.seq > seq)
          .sort((a, b) => a.seq - b.seq)
          .map((d) => ({ data: d.data }));
        return { rows: rows as T[] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const adapter = new PostgresPersistenceAdapter(client);
  assert.equal(await adapter.loadSnapshot('room-pg'), null);

  const d1 = new Uint8Array([10, 20, 30]);
  const d2 = new Uint8Array([40, 50]);
  const seq1 = await adapter.appendDelta('room-pg', d1);
  const seq2 = await adapter.appendDelta('room-pg', d2);
  assert.equal(seq1, 1);
  assert.equal(seq2, 2);

  const all = await adapter.getDeltasSince('room-pg', 0);
  assert.equal(all.length, 2);
  assert.deepEqual(all[0], d1);
  assert.deepEqual(all[1], d2);

  const since1 = await adapter.getDeltasSince('room-pg', seq1);
  assert.equal(since1.length, 1);
  assert.deepEqual(since1[0], d2);

  const snap = new Uint8Array([99, 100]);
  await adapter.saveSnapshot('room-pg', snap);
  assert.deepEqual(await adapter.loadSnapshot('room-pg'), snap);
  assert.deepEqual(await adapter.getDeltasSince('room-pg', 0), []);

  await checkRoomManagement(adapter);
});

test('Redis ping uses the native command when available and handles disconnects', async () => {
  const client = {
    async ping() { return 'PONG'; },
    async get() { throw new Error('unexpected read'); },
    async set() {},
    async del() {},
    async rpush() { return 0; },
    async lrange() { return []; },
  };
  const adapter = new RedisPersistenceAdapter(client);
  assert.equal(await adapter.ping(), true);
  client.ping = async () => { throw new Error('disconnected'); };
  assert.equal(await adapter.ping(), false);
});

test('Postgres ping checks connectivity without initializing tables', async () => {
  const queries: string[] = [];
  const client: PostgresClientLike = {
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    },
  };
  const adapter = new PostgresPersistenceAdapter(client);
  assert.equal(await adapter.ping(), true);
  assert.deepEqual(queries, ['SELECT 1']);
  client.query = async () => { throw new Error('disconnected'); };
  assert.equal(await adapter.ping(), false);
});
