import type { PersistenceAdapter } from './index.js';

export interface PostgresQueryResultLike<T = Record<string, unknown>> {
  rows: T[];
}

export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<PostgresQueryResultLike<T>>;
}

export class PostgresPersistenceAdapter implements PersistenceAdapter {
  private readonly client: PostgresClientLike;
  private initialized = false;

  constructor(client: PostgresClientLike) {
    this.client = client;
  }

  async ping(): Promise<boolean> {
    try {
      await this.client.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.client.query(`
      CREATE TABLE IF NOT EXISTS zorv_snapshots (
        room_id TEXT PRIMARY KEY,
        data BYTEA NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);
    await this.client.query(`
      CREATE TABLE IF NOT EXISTS zorv_deltas (
        seq BIGSERIAL PRIMARY KEY,
        room_id TEXT NOT NULL,
        data BYTEA NOT NULL,
        created_at BIGINT NOT NULL
      );
    `);
    await this.client.query(
      'CREATE INDEX IF NOT EXISTS idx_zorv_deltas_room ON zorv_deltas (room_id, seq);',
    );
    this.initialized = true;
  }

  async loadSnapshot(roomId: string): Promise<Uint8Array | null> {
    await this.init();
    const res = await this.client.query<{ data?: Uint8Array | Buffer }>(
      'SELECT data FROM zorv_snapshots WHERE room_id = $1',
      [roomId],
    );
    const row = res.rows[0];
    if (!row?.data) {
      return null;
    }
    return new Uint8Array(row.data);
  }

  async saveSnapshot(roomId: string, snapshot: Uint8Array): Promise<void> {
    await this.init();
    const now = Date.now();
    await this.client.query('BEGIN');
    try {
      await this.client.query(
        'INSERT INTO zorv_snapshots (room_id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (room_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at',
        [roomId, Buffer.from(snapshot), now],
      );
      await this.client.query('DELETE FROM zorv_deltas WHERE room_id = $1', [roomId]);
      await this.client.query('COMMIT');
    } catch (err) {
      await this.client.query('ROLLBACK');
      throw err;
    }
  }

  async appendDelta(roomId: string, delta: Uint8Array): Promise<number> {
    await this.init();
    const now = Date.now();
    const res = await this.client.query<{ seq?: number | string }>(
      'INSERT INTO zorv_deltas (room_id, data, created_at) VALUES ($1, $2, $3) RETURNING seq',
      [roomId, Buffer.from(delta), now],
    );
    return Number(res.rows[0]?.seq ?? 0);
  }

  async getDeltasSince(roomId: string, seq = 0): Promise<Uint8Array[]> {
    await this.init();
    const res = await this.client.query<{ data: Uint8Array | Buffer }>(
      'SELECT data FROM zorv_deltas WHERE room_id = $1 AND seq > $2 ORDER BY seq ASC',
      [roomId, seq],
    );
    return res.rows.map((r) => new Uint8Array(r.data));
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.init();
    // One statement, so both deletes are atomic even when the client is a connection pool.
    await this.client.query(
      'WITH deleted_deltas AS (DELETE FROM zorv_deltas WHERE room_id = $1) DELETE FROM zorv_snapshots WHERE room_id = $1',
      [roomId],
    );
  }

  async listRooms(): Promise<string[]> {
    await this.init();
    const res = await this.client.query<{ room_id: string }>(
      'SELECT room_id FROM zorv_snapshots UNION SELECT room_id FROM zorv_deltas',
    );
    return res.rows.map((r) => r.room_id);
  }
}
