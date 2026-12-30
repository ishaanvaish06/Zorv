import type { PersistenceAdapter } from './index.js';

export interface RedisMultiLike {
  set(key: string, value: string): RedisMultiLike;
  del(...keys: string[]): RedisMultiLike;
  exec(): Promise<unknown>;
}

export interface RedisClientLike {
  ping?(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  rpush(key: string, ...values: string[]): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  multi?(): RedisMultiLike;
  scan?(
    cursor: string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number,
  ): Promise<[cursor: string, keys: string[]]>;
}

export class RedisPersistenceAdapter implements PersistenceAdapter {
  private readonly client: RedisClientLike;
  private readonly prefix: string;

  constructor(client: RedisClientLike, prefix = 'zorv') {
    this.client = client;
    this.prefix = prefix;
  }

  async ping(): Promise<boolean> {
    try {
      if (this.client.ping) {
        return (await this.client.ping()) === 'PONG';
      }
      await this.client.get(`${this.prefix}:health`);
      return true;
    } catch {
      return false;
    }
  }

  private snapKey(roomId: string): string {
    return `${this.prefix}:snap:${roomId}`;
  }

  private deltasKey(roomId: string): string {
    return `${this.prefix}:deltas:${roomId}`;
  }

  private seqBaseKey(roomId: string): string {
    return `${this.prefix}:seqbase:${roomId}`;
  }

  private async readSeqBase(roomId: string): Promise<number> {
    const raw = await this.client.get(this.seqBaseKey(roomId));
    if (raw === null) {
      return 0;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  async loadSnapshot(roomId: string): Promise<Uint8Array | null> {
    const b64 = await this.client.get(this.snapKey(roomId));
    if (b64 === null) {
      return null;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  async saveSnapshot(roomId: string, snapshot: Uint8Array): Promise<void> {
    const b64 = Buffer.from(snapshot).toString('base64');
    const prevBase = await this.readSeqBase(roomId);
    const existing = await this.client.lrange(this.deltasKey(roomId), 0, -1);
    const nextBase = prevBase + existing.length;
    if (this.client.multi) {
      await this.client
        .multi()
        .set(this.snapKey(roomId), b64)
        .set(this.seqBaseKey(roomId), String(nextBase))
        .del(this.deltasKey(roomId))
        .exec();
      return;
    }
    await this.client.set(this.seqBaseKey(roomId), String(nextBase));
    await this.client.set(this.snapKey(roomId), b64);
    await this.client.del(this.deltasKey(roomId));
  }

  async appendDelta(roomId: string, delta: Uint8Array): Promise<number> {
    const b64 = Buffer.from(delta).toString('base64');
    const [base, len] = await Promise.all([
      this.readSeqBase(roomId),
      this.client.rpush(this.deltasKey(roomId), b64),
    ]);
    return base + len;
  }

  async getDeltasSince(roomId: string, seq = 0): Promise<Uint8Array[]> {
    const base = await this.readSeqBase(roomId);
    const start = Math.max(0, seq - base);
    const items = await this.client.lrange(this.deltasKey(roomId), start, -1);
    return items.map((b64) => new Uint8Array(Buffer.from(b64, 'base64')));
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.client.del(this.snapKey(roomId), this.deltasKey(roomId), this.seqBaseKey(roomId));
  }

  async listRooms(): Promise<string[]> {
    if (!this.client.scan) {
      throw new Error('RedisPersistenceAdapter.listRooms requires a client with scan support');
    }
    const keyPrefixes = [this.snapKey(''), this.deltasKey('')];
    // Escape glob characters so a prefix such as "app[1]" is matched literally.
    const pattern = `${this.prefix.replace(/[\\*?[\]]/g, '\\$&')}:*`;
    // SCAN may return the same key more than once, and a room can have both keys.
    const rooms = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
      for (const key of keys) {
        const keyPrefix = keyPrefixes.find((p) => key.startsWith(p));
        if (keyPrefix !== undefined) {
          rooms.add(key.slice(keyPrefix.length));
        }
      }
      cursor = next;
    } while (cursor !== '0');
    return [...rooms];
  }
}
