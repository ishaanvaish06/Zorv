# @zorv/adapters

Persistence adapters for Zorv. Each adapter stores a room snapshot and the ordered deltas that follow it, so a room can be restored after a restart.

The package exports one shared interface and three reference implementations:

| Export | Import path | Backing store |
| --- | --- | --- |
| `PersistenceAdapter` | `@zorv/adapters` | Interface only |
| `SqlitePersistenceAdapter` | `@zorv/adapters/sqlite` | A SQLite database you open |
| `RedisPersistenceAdapter` | `@zorv/adapters/redis` | A Redis client you connect |
| `PostgresPersistenceAdapter` | `@zorv/adapters/postgres` | A connected PostgreSQL client |

All three adapters also export from `@zorv/adapters`. The subpath imports are useful when you only want one implementation in your bundle.

## Installation

Install the adapter package together with the client library for the store you plan to use. Use a scratch database for these examples. Run each snippet as a separate ES module.

For SQLite:

```bash
npm install @zorv/adapters better-sqlite3
```

For Redis:

```bash
npm install @zorv/adapters ioredis
```

## SQLite

Open a database with `better-sqlite3` and pass it to `SqlitePersistenceAdapter`. The adapter creates its `zorv_snapshots` and `zorv_deltas` tables when it is constructed, so there is no separate migration step.

```ts
import Database from 'better-sqlite3';
import { SqlitePersistenceAdapter } from '@zorv/adapters/sqlite';

const db = new Database('./zorv.db');
const adapter = new SqlitePersistenceAdapter(db);

const roomId = 'room-1';

// Store deltas as they arrive. appendDelta returns the sequence number
// assigned to the delta within the room.
const seq = await adapter.appendDelta(roomId, new Uint8Array([1, 2, 3]));

// Read back every delta after a sequence number you already have.
// Pass 0, or omit the argument, to read from the start.
const deltas = await adapter.getDeltasSince(roomId, seq);

// Saving a snapshot replaces the stored snapshot for the room and
// clears the deltas that the snapshot already includes.
await adapter.saveSnapshot(roomId, new Uint8Array([9, 9, 9]));

// Returns null when the room has no saved snapshot.
const snapshot = await adapter.loadSnapshot(roomId);

// The adapter does not own the database handle, so close it yourself.
db.close();
```

### SQLite configuration

* The database path is the main persistence choice. A file path such as `./zorv.db` survives restarts, while `:memory:` keeps data only for the life of the process and is handy in tests.
* Because you own the database handle, you can set SQLite pragmas before creating the adapter. For example, `db.pragma('journal_mode = WAL')` enables write ahead logging, which is a common choice for a server process that reads and writes at the same time.
* Back up the database file with your usual SQLite backup routine. The adapter tables live alongside any other tables in the same database.
* Any object with a compatible `prepare` method satisfies the adapter, which is why the tests can use the built in `node:sqlite` database instead of `better-sqlite3`.

## Redis

Connect an `ioredis` client and pass it to `RedisPersistenceAdapter`. The optional second argument is a key prefix, which defaults to `zorv`. Use a distinct prefix when several applications or environments share one Redis instance.

```ts
import Redis from 'ioredis';
import { RedisPersistenceAdapter } from '@zorv/adapters/redis';

const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const adapter = new RedisPersistenceAdapter(client, 'myapp');

const roomId = 'room-1';

// Store deltas as they arrive. appendDelta returns the sequence number
// assigned to the delta within the room.
const seq = await adapter.appendDelta(roomId, new Uint8Array([1, 2, 3]));

// Read back every delta after a sequence number you already have.
// Pass 0, or omit the argument, to read from the start.
const deltas = await adapter.getDeltasSince(roomId, seq);

// Saving a snapshot replaces the stored snapshot for the room and
// clears the deltas that the snapshot already includes.
await adapter.saveSnapshot(roomId, new Uint8Array([9, 9, 9]));

// Returns null when the room has no saved snapshot.
const snapshot = await adapter.loadSnapshot(roomId);

// The adapter does not own the client, so close it yourself.
await client.quit();
```

### Redis configuration

* Connection settings belong to the client you pass in, so pass a URL, host and port options, TLS settings or a password through the `ioredis` constructor as your deployment requires.
* Keys are namespaced by the prefix. With the default prefix, a room uses `zorv:room:<roomId>:snapshot`, `zorv:room:<roomId>:deltas` and `zorv:room:<roomId>:seq`. A custom prefix replaces the leading `zorv` segment.
* Durability depends on your Redis server configuration. Enable AOF or RDB persistence on the server if room data must survive a Redis restart, and keep snapshots and deltas in a database that is not configured for eviction.
* The adapter uses `get`, `set`, `rpush`, `lrange`, `del` and optional `multi`. Pruning requires `eval`. Use EVAL-capable clients for every reader and writer sharing a pruned room so reads, appends and snapshots observe the list and sequence offset atomically.
* `listRooms` also needs the client's `scan` method. It walks the keyspace in batches with `SCAN` instead of blocking the server with `KEYS`. It does not support Redis Cluster or the `ioredis` `keyPrefix` option, so use the adapter's own prefix argument instead.

## PostgreSQL

Install `npm install @zorv/adapters pg` and set `DATABASE_URL` to a disposable
PostgreSQL database. The client needs permission to create the adapter tables
and index. Use a dedicated client so snapshot transactions stay on one connection.

```js
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresPersistenceAdapter } from '@zorv/adapters/postgres';

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const adapter = new PostgresPersistenceAdapter(client);
  const roomId = randomUUID();
  await adapter.init();
  await adapter.saveSnapshot(roomId, new Uint8Array([1, 2]));
  await adapter.appendDelta(roomId, new Uint8Array([3]));
  console.log(await adapter.loadSnapshot(roomId)); // bytes 1, 2
  console.log(await adapter.getDeltasSince(roomId)); // one delta containing 3
  await adapter.deleteRoom(roomId);
} finally {
  await client.end();
}
```

## Choosing an adapter

* Pick PostgreSQL to keep snapshots and deltas in your existing relational database.

* Pick SQLite for a single server process or a small deployment where a local database file is enough. It needs no extra service to run.
* Pick Redis when several server processes need to share the same room state, or when you already operate Redis for other parts of your stack.

## Adapter interface

All three implementations satisfy the same `PersistenceAdapter` interface, so application code can depend on the interface and swap the backing store without other changes.

```ts
interface PersistenceAdapter {
  loadSnapshot(roomId: string): Promise<Uint8Array | null>;
  saveSnapshot(roomId: string, snapshot: Uint8Array): Promise<void>;
  appendDelta(roomId: string, delta: Uint8Array): Promise<number>;
  getDeltasSince(roomId: string, seq?: number): Promise<Uint8Array[]>;
  pruneDeltas(roomId: string, beforeSeq: number): Promise<number>;
  deleteRoom(roomId: string): Promise<void>;
  listRooms(): Promise<string[]>;
}
```

Notes that apply to all three adapters:

* Sequence numbers increase but may have gaps. PostgreSQL shares a sequence across rooms.
* `getDeltasSince` returns deltas with a sequence number greater than the one you pass, in the order they were appended.
* `pruneDeltas(roomId, 10)` removes only deltas with sequence numbers below 10 in that room and returns the number removed. It leaves the snapshot and remaining sequence numbers intact. Only prune deltas you no longer need for recovery.
* `saveSnapshot` clears the stored deltas for the room, because the snapshot supersedes them.
* `deleteRoom` removes the snapshot and all deltas for the room. Deleting a room that does not exist does nothing. In Redis, a room that is created again under the same id starts its sequence numbers from 1, so clients should drop any sequence number they saved before the delete.
* `listRooms` returns each room that has a snapshot or deltas once, in no particular order.
* No adapter opens or closes your database or client. Create the handle, pass it in, and close it during your own shutdown.
