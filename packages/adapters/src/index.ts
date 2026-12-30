export interface PersistenceAdapter {
  loadSnapshot(roomId: string): Promise<Uint8Array | null>;
  saveSnapshot(roomId: string, snapshot: Uint8Array): Promise<void>;
  appendDelta(roomId: string, delta: Uint8Array): Promise<number>;
  getDeltasSince(roomId: string, seq?: number): Promise<Uint8Array[]>;
  /** Remove the room's snapshot and deltas. Does nothing if the room does not exist. */
  deleteRoom(roomId: string): Promise<void>;
  /** List every room that has a snapshot or deltas, once each and in no particular order. */
  listRooms(): Promise<string[]>;
}

export { SqlitePersistenceAdapter, type SqliteDatabaseLike, type SqliteStatementLike } from './sqlite.js';
export { RedisPersistenceAdapter, type RedisClientLike } from './redis.js';
export {
  PostgresPersistenceAdapter,
  type PostgresClientLike,
  type PostgresQueryResultLike,
} from './postgres.js';
