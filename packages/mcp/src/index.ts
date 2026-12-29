#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { ZorvDoc, ZorvMap } from '@zorv/core';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface AgentPresence {
  agentId: string;
  cursor: number;
  selectionEnd?: number;
  status?: string;
  updatedAt: number;
  expiresAt: number;
}

interface SectionLease {
  leaseId: string;
  agentId: string;
  start: number;
  end: number;
  section?: string;
  acquiredAt: number;
  expiresAt: number;
}

interface RoomState {
  doc: ZorvDoc;
  meta: ZorvMap;
  presenceKeys: Set<string>;
  leaseKeys: Set<string>;
}

const DEFAULT_TTL_MS = 30_000;
const MAX_TTL_MS = 3_600_000;
const PRESENCE_PREFIX = 'presence:';
const LEASE_PREFIX = 'lease:';

const rooms = new Map<string, RoomState>();

const TOOLS = [
  {
    name: 'zorv_open_buffer',
    description: 'Open or initialize a live CRDT buffer for a roomId',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
        initialText: { type: 'string', description: 'Optional initial text when creating a new buffer' },
      },
      required: ['roomId'],
    },
  },
  {
    name: 'zorv_list_buffers',
    description: 'List the room IDs of all open buffers as a JSON array',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'zorv_read_buffer',
    description: 'Read the current converged text of a CRDT buffer',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
      },
      required: ['roomId'],
    },
  },
  {
    name: 'zorv_apply_patch',
    description: 'Apply an atomic delete and insert patch at a character index (respecting active section leases when agentId is provided)',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
        index: { type: 'number', description: 'Zero-based character offset' },
        deleteLen: { type: 'number', description: 'Number of characters to delete at index' },
        insertText: { type: 'string', description: 'Text to insert at index after deletion' },
        agentId: { type: 'string', description: 'Optional agent identifier used to enforce active section leases held by other agents' },
      },
      required: ['roomId', 'index', 'deleteLen', 'insertText'],
    },
  },
  {
    name: 'zorv_get_stats',
    description: 'Get live CRDT statistics (activeChars, tombstoneChars, blockCount, rawBytes, compressedBytes)',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
      },
      required: ['roomId'],
    },
  },
  {
    name: 'zorv_inspect_document',
    description: 'Inspect read-only document metadata (character count, tombstone count, and state vector summary) without mutating state',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
      },
      required: ['roomId'],
    },
  },
  {
    name: 'zorv_register_presence',
    description: 'Register or refresh an AI agent cursor/selection presence entry in the room ZorvMap',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
        agentId: { type: 'string', description: 'Unique AI agent identifier' },
        cursor: { type: 'number', description: 'Zero-based cursor character offset' },
        selectionEnd: { type: 'number', description: 'Optional zero-based selection end offset' },
        status: { type: 'string', description: 'Optional agent status label (e.g. reading, editing, idle)' },
        ttlMs: { type: 'number', description: 'Optional presence TTL in milliseconds (default 30000)' },
      },
      required: ['roomId', 'agentId', 'cursor'],
    },
  },
  {
    name: 'zorv_acquire_lease',
    description: 'Acquire or renew a conflict-free section/cursor lease backed by ZorvMap so multiple agents edit separate sections safely',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
        agentId: { type: 'string', description: 'Unique AI agent identifier' },
        start: { type: 'number', description: 'Zero-based inclusive start offset of the section lease' },
        end: { type: 'number', description: 'Zero-based exclusive end offset (or equal to start for a cursor lease)' },
        section: { type: 'string', description: 'Optional human-readable section name' },
        ttlMs: { type: 'number', description: 'Optional lease TTL in milliseconds (default 30000)' },
      },
      required: ['roomId', 'agentId', 'start', 'end'],
    },
  },
  {
    name: 'zorv_release_lease',
    description: 'Release one lease by leaseId or all leases held by an agent in the room',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
        agentId: { type: 'string', description: 'Unique AI agent identifier' },
        leaseId: { type: 'string', description: 'Optional specific leaseId to release; omit to release all leases held by agentId' },
      },
      required: ['roomId', 'agentId'],
    },
  },
  {
    name: 'zorv_list_leases',
    description: 'List active non-expired section leases and agent presence entries stored in the room ZorvMap',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
      },
      required: ['roomId'],
    },
  },
  {
    name: 'zorv_close_buffer',
    description: 'Close an open CRDT buffer and release its WASM memory',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Unique buffer / room identifier' },
      },
      required: ['roomId'],
    },
  },
];

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) {
    return;
  }
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) {
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function requireRoom(roomId: string): RoomState {
  const room = rooms.get(roomId);
  if (!room) {
    throw new Error(`Buffer not open for roomId: ${roomId}`);
  }
  return room;
}

const MAX_UINT32 = 0xffffffff;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function requireRoomId(args: Record<string, unknown>): string {
  return requireNonEmptyString(args, 'roomId');
}

function requireUint32Int(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new Error(`${field} must be an integer between 0 and ${MAX_UINT32}`);
  }
  return value;
}

function parseTtlMs(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_TTL_MS;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TTL_MS) {
    throw new Error(`ttlMs must be an integer between 1 and ${MAX_TTL_MS}`);
  }
  return value;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  if (aStart === aEnd || bStart === bEnd) {
    return aStart <= bEnd && bStart <= aEnd;
  }
  return aStart < bEnd && bStart < aEnd;
}

function getActiveLeases(room: RoomState, now: number): SectionLease[] {
  const active: SectionLease[] = [];
  for (const key of Array.from(room.leaseKeys)) {
    const raw = room.meta.get(key);
    if (!raw) {
      room.leaseKeys.delete(key);
      continue;
    }
    try {
      const lease = JSON.parse(raw) as SectionLease;
      if (lease.expiresAt <= now) {
        room.meta.delete(key);
        room.leaseKeys.delete(key);
        continue;
      }
      active.push(lease);
    } catch {
      room.meta.delete(key);
      room.leaseKeys.delete(key);
    }
  }
  return active;
}

function getActivePresence(room: RoomState, now: number): AgentPresence[] {
  const active: AgentPresence[] = [];
  for (const key of Array.from(room.presenceKeys)) {
    const raw = room.meta.get(key);
    if (!raw) {
      room.presenceKeys.delete(key);
      continue;
    }
    try {
      const entry = JSON.parse(raw) as AgentPresence;
      if (entry.expiresAt <= now) {
        room.meta.delete(key);
        room.presenceKeys.delete(key);
        continue;
      }
      active.push(entry);
    } catch {
      room.meta.delete(key);
      room.presenceKeys.delete(key);
    }
  }
  return active;
}

function findConflictingLease(
  leases: SectionLease[],
  agentId: string,
  start: number,
  end: number,
): SectionLease | undefined {
  return leases.find((lease) => lease.agentId !== agentId && rangesOverlap(lease.start, lease.end, start, end));
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'zorv_open_buffer') {
    const roomId = requireRoomId(args);
    let room = rooms.get(roomId);
    if (!room) {
      if (args.initialText !== undefined && typeof args.initialText !== 'string') {
        throw new Error('initialText must be a string');
      }
      const doc = await ZorvDoc.create();
      let meta: ZorvMap;
      try {
        meta = await ZorvMap.create();
      } catch (err) {
        doc.destroy();
        throw err;
      }
      if (typeof args.initialText === 'string' && args.initialText.length > 0) {
        doc.insert(0, args.initialText);
      }
      room = { doc, meta, presenceKeys: new Set(), leaseKeys: new Set() };
      rooms.set(roomId, room);
    }
    return {
      content: [{ type: 'text', text: room.doc.getText() }],
    };
  }

  if (name === 'zorv_list_buffers') {
    return {
      content: [{ type: 'text', text: JSON.stringify([...rooms.keys()]) }],
    };
  }

  if (name === 'zorv_read_buffer') {
    const room = requireRoom(requireRoomId(args));
    return {
      content: [{ type: 'text', text: room.doc.getText() }],
    };
  }

  if (name === 'zorv_apply_patch') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const index = requireUint32Int(args.index, 'index');
    const deleteLen = requireUint32Int(args.deleteLen, 'deleteLen');
    if (typeof args.insertText !== 'string') {
      throw new Error('insertText must be a string');
    }
    if (args.agentId !== undefined) {
      const agentId = requireNonEmptyString(args, 'agentId');
      const now = Date.now();
      const activeLeases = getActiveLeases(room, now);
      const patchEnd = index + deleteLen;
      const conflict = findConflictingLease(activeLeases, agentId, index, patchEnd);
      if (conflict) {
        throw new Error(
          `Patch at [${index}, ${patchEnd}] conflicts with active lease ${conflict.leaseId} held by ${conflict.agentId} on [${conflict.start}, ${conflict.end}]`,
        );
      }
    }
    const insertText = args.insertText;
    if (deleteLen > 0) {
      room.doc.delete(index, deleteLen);
    }
    if (insertText.length > 0) {
      room.doc.insert(index, insertText);
    }
    return {
      content: [{ type: 'text', text: room.doc.getText() }],
    };
  }

  if (name === 'zorv_get_stats') {
    const room = requireRoom(requireRoomId(args));
    return {
      content: [{ type: 'text', text: JSON.stringify(room.doc.getStats()) }],
    };
  }

  if (name === 'zorv_inspect_document') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const stats = room.doc.getStats();
    const stateVector = room.doc.getStateVector();
    const now = Date.now();
    const summary = {
      roomId,
      characterCount: stats.activeChars,
      tombstoneCount: stats.tombstoneChars,
      blockCount: stats.blockCount,
      pendingOps: stats.pendingOps,
      rawBytes: stats.rawBytes,
      compressedBytes: stats.compressedBytes,
      activeLeases: getActiveLeases(room, now).length,
      activeAgents: getActivePresence(room, now).length,
      stateVector: {
        byteLength: stateVector.byteLength,
        hex: Buffer.from(stateVector).toString('hex'),
        base64: Buffer.from(stateVector).toString('base64'),
      },
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(summary) }],
    };
  }

  if (name === 'zorv_register_presence') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const agentId = requireNonEmptyString(args, 'agentId');
    const cursor = requireUint32Int(args.cursor, 'cursor');
    const selectionEnd =
      args.selectionEnd !== undefined ? requireUint32Int(args.selectionEnd, 'selectionEnd') : undefined;
    if (args.status !== undefined && typeof args.status !== 'string') {
      throw new Error('status must be a string');
    }
    const ttlMs = parseTtlMs(args.ttlMs);
    const now = Date.now();
    const presence: AgentPresence = {
      agentId,
      cursor,
      ...(selectionEnd !== undefined ? { selectionEnd } : {}),
      ...(typeof args.status === 'string' && args.status.length > 0 ? { status: args.status } : {}),
      updatedAt: now,
      expiresAt: now + ttlMs,
    };
    const key = `${PRESENCE_PREFIX}${agentId}`;
    room.meta.set(key, JSON.stringify(presence));
    room.presenceKeys.add(key);
    const activePresence = getActivePresence(room, now);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ roomId, presence, activeAgents: activePresence.length }),
        },
      ],
    };
  }

  if (name === 'zorv_acquire_lease') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const agentId = requireNonEmptyString(args, 'agentId');
    const start = requireUint32Int(args.start, 'start');
    const end = requireUint32Int(args.end, 'end');
    if (end < start) {
      throw new Error('end must be greater than or equal to start');
    }
    if (args.section !== undefined && typeof args.section !== 'string') {
      throw new Error('section must be a string');
    }
    const ttlMs = parseTtlMs(args.ttlMs);
    const now = Date.now();
    const activeLeases = getActiveLeases(room, now);
    const conflict = findConflictingLease(activeLeases, agentId, start, end);
    if (conflict) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ roomId, granted: false, conflict }),
          },
        ],
      };
    }
    const existingOwn = activeLeases.find(
      (lease) => lease.agentId === agentId && rangesOverlap(lease.start, lease.end, start, end),
    );
    const leaseId = existingOwn ? existingOwn.leaseId : `lease-${randomUUID().slice(0, 12)}`;
    const lease: SectionLease = {
      leaseId,
      agentId,
      start,
      end,
      ...(typeof args.section === 'string' && args.section.length > 0 ? { section: args.section } : {}),
      acquiredAt: existingOwn ? existingOwn.acquiredAt : now,
      expiresAt: now + ttlMs,
    };
    const key = `${LEASE_PREFIX}${leaseId}`;
    room.meta.set(key, JSON.stringify(lease));
    room.leaseKeys.add(key);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ roomId, granted: true, renewed: Boolean(existingOwn), lease }),
        },
      ],
    };
  }

  if (name === 'zorv_release_lease') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const agentId = requireNonEmptyString(args, 'agentId');
    const now = Date.now();
    const activeLeases = getActiveLeases(room, now);
    const released: string[] = [];

    if (args.leaseId !== undefined) {
      const leaseId = requireNonEmptyString(args, 'leaseId');
      const target = activeLeases.find((lease) => lease.leaseId === leaseId);
      if (target) {
        if (target.agentId !== agentId) {
          throw new Error(`Lease ${leaseId} is owned by ${target.agentId}, not ${agentId}`);
        }
        const key = `${LEASE_PREFIX}${leaseId}`;
        room.meta.delete(key);
        room.leaseKeys.delete(key);
        released.push(leaseId);
      }
    } else {
      for (const lease of activeLeases) {
        if (lease.agentId === agentId) {
          const key = `${LEASE_PREFIX}${lease.leaseId}`;
          room.meta.delete(key);
          room.leaseKeys.delete(key);
          released.push(lease.leaseId);
        }
      }
    }

    const remainingLeases = getActiveLeases(room, now).length;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ roomId, released, remainingLeases }),
        },
      ],
    };
  }

  if (name === 'zorv_list_leases') {
    const roomId = requireRoomId(args);
    const room = requireRoom(roomId);
    const now = Date.now();
    const leases = getActiveLeases(room, now);
    const presence = getActivePresence(room, now);
    const metaDeltaBytes = room.meta.encodeDelta().byteLength;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ roomId, leases, presence, metaDeltaBytes }),
        },
      ],
    };
  }

  if (name === 'zorv_close_buffer') {
    const roomId = requireRoomId(args);
    const room = rooms.get(roomId);
    if (!room) {
      throw new Error(`Buffer not open for roomId: ${roomId}`);
    }
    room.doc.destroy();
    room.meta.destroy();
    rooms.delete(roomId);
    return {
      content: [{ type: 'text', text: `closed:${roomId}` }],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let requestQueue: Promise<void> = Promise.resolve();

async function handleLine(line: string): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (!isPlainObject(parsed) || typeof parsed.method !== 'string') {
    const id = isPlainObject(parsed) ? (parsed.id as string | number | null | undefined) : null;
    sendError(id ?? null, -32600, 'Invalid Request');
    return;
  }
  const req = parsed as unknown as JsonRpcRequest;

  try {
    if (req.method === 'initialize') {
      sendResult(req.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: '@zorv/mcp', version: '0.1.0' },
      });
      return;
    }

    if (req.method === 'notifications/initialized') {
      return;
    }

    if (req.method === 'ping') {
      sendResult(req.id, {});
      return;
    }

    if (req.method === 'tools/list') {
      sendResult(req.id, { tools: TOOLS });
      return;
    }

    if (req.method === 'tools/call') {
      const params = isPlainObject(req.params) ? req.params : {};
      if (typeof params.name !== 'string' || !params.name) {
        sendError(req.id, -32602, 'Invalid params: name must be a non-empty string');
        return;
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(args)) {
        sendError(req.id, -32602, 'Invalid params: arguments must be an object');
        return;
      }
      try {
        const result = await callTool(params.name, args);
        sendResult(req.id, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendResult(req.id, {
          content: [{ type: 'text', text: message }],
          isError: true,
        });
      }
      return;
    }

    sendError(req.id, -32601, `Method not found: ${req.method}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendError(req.id, -32603, message);
  }
}

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') {
    process.exit(0);
  }
});

rl.on('line', (line) => {
  requestQueue = requestQueue.then(() => handleLine(line));
});

rl.on('close', () => {
  void requestQueue.finally(() => {
    for (const room of rooms.values()) {
      room.doc.destroy();
      room.meta.destroy();
    }
    rooms.clear();
    if (process.stdout.writableLength > 0) {
      process.stdout.once('finish', () => process.exit(0));
      process.stdout.end();
    } else {
      process.exit(0);
    }
  });
});
