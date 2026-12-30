import jwt from 'jsonwebtoken';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

interface ClientSocket extends WebSocket {
  isAlive: boolean;
  roomId?: string;
  peerId?: string;
  clientIp?: string;
  ipTracked?: boolean;
  msgTimestamps?: number[];
}

interface JoinRoomMessage {
  type: 'join-room';
  roomId: string;
  peerId: string;
  token?: string;
}

interface SignalMessage {
  type: 'signal';
  to: string;
  from: string;
  data: unknown;
}

type InboundMessage = JoinRoomMessage | SignalMessage;

const AUTH_ENABLED = process.env.AUTH_ENABLED === 'true';
const AUTH_SECRET = process.env.AUTH_SECRET;

if (AUTH_ENABLED && !AUTH_SECRET?.trim()) {
  throw new Error('AUTH_SECRET is required when AUTH_ENABLED is true');
}

const PORT = Number.parseInt(process.env.PORT ?? '8080', 10) || 8080;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_ID_LENGTH = 128;
const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const MAX_PAYLOAD_BYTES = parsePositiveInt(process.env.MAX_MESSAGE_BYTES, 64 * 1024);
const RATE_LIMIT_WINDOW_MS = parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 10_000);
const RATE_LIMIT_MAX_MSGS = parsePositiveInt(process.env.RATE_LIMIT_MAX_MSGS, 60);
const RATE_LIMIT_IP_MAX_MSGS = parsePositiveInt(
  process.env.RATE_LIMIT_IP_MAX_MSGS,
  RATE_LIMIT_MAX_MSGS * 5,
);
const MAX_CONNS_PER_IP = parsePositiveInt(process.env.MAX_CONNS_PER_IP, 20);
const MAX_ROOMS = parsePositiveInt(process.env.MAX_ROOMS, 500);
const MAX_PEERS_PER_ROOM = parsePositiveInt(process.env.MAX_PEERS_PER_ROOM, 16);

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0),
);

const ipConnections = new Map<string, number>();
const ipMsgTimestamps = new Map<string, number[]>();

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const firstHop = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0]
      : undefined;
  const candidate = firstHop?.trim() || req.socket.remoteAddress || 'unknown';
  return candidate.slice(0, 128);
}

function trackIpConnection(ws: ClientSocket, ip: string): boolean {
  const active = ipConnections.get(ip) ?? 0;
  if (active >= MAX_CONNS_PER_IP) {
    return false;
  }
  ipConnections.set(ip, active + 1);
  ws.clientIp = ip;
  ws.ipTracked = true;
  return true;
}

function releaseIpConnection(ws: ClientSocket): void {
  if (!ws.ipTracked || !ws.clientIp) {
    return;
  }
  ws.ipTracked = false;
  const active = ipConnections.get(ws.clientIp) ?? 0;
  if (active <= 1) {
    ipConnections.delete(ws.clientIp);
  } else {
    ipConnections.set(ws.clientIp, active - 1);
  }
}

function recordWindowHit(timestamps: number[] | undefined, now: number, limit: number): { allowed: boolean; next: number[] } {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const next = (timestamps ?? []).filter((t) => t > cutoff);
  next.push(now);
  return { allowed: next.length <= limit, next };
}

function checkRateLimit(ws: ClientSocket): boolean {
  const now = Date.now();
  const conn = recordWindowHit(ws.msgTimestamps, now, RATE_LIMIT_MAX_MSGS);
  ws.msgTimestamps = conn.next;
  if (!conn.allowed) {
    return false;
  }
  if (ws.clientIp) {
    const perIp = recordWindowHit(ipMsgTimestamps.get(ws.clientIp), now, RATE_LIMIT_IP_MAX_MSGS);
    ipMsgTimestamps.set(ws.clientIp, perIp.next);
    if (!perIp.allowed) {
      return false;
    }
  }
  return true;
}

const rooms = new Map<string, Map<string, ClientSocket>>();
let relayedMessages = 0;

function formatMetrics(): string {
  let connectedPeers = 0;
  for (const room of rooms.values()) {
    connectedPeers += room.size;
  }

  return [
    '# HELP zorv_signaling_active_rooms Rooms with at least one peer.',
    '# TYPE zorv_signaling_active_rooms gauge',
    `zorv_signaling_active_rooms ${rooms.size}`,
    '# HELP zorv_signaling_connected_peers Peers currently joined to rooms.',
    '# TYPE zorv_signaling_connected_peers gauge',
    `zorv_signaling_connected_peers ${connectedPeers}`,
    '# HELP zorv_signaling_relayed_messages_total Signals forwarded to peers since startup.',
    '# TYPE zorv_signaling_relayed_messages_total counter',
    `zorv_signaling_relayed_messages_total ${relayedMessages}`,
    '',
  ].join('\n');
}

function sendJson(ws: WebSocket, payload: unknown): boolean {
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  ws.send(JSON.stringify(payload));
  return true;
}

function leaveCurrentRoom(ws: ClientSocket): void {
  const { roomId, peerId } = ws;
  if (!roomId || !peerId) {
    return;
  }
  const room = rooms.get(roomId);
  if (!room) {
    ws.roomId = undefined;
    ws.peerId = undefined;
    return;
  }
  if (room.get(peerId) === ws) {
    room.delete(peerId);
    for (const peer of room.values()) {
      sendJson(peer, { type: 'peer-left', roomId, peerId });
    }
    if (room.size === 0) {
      rooms.delete(roomId);
    }
  }
  ws.roomId = undefined;
  ws.peerId = undefined;
}

function isAuthorizedForRoom(msg: JoinRoomMessage): boolean {
  if (!AUTH_ENABLED) {
    return true;
  }

  if (typeof msg.token !== 'string' || !msg.token || !AUTH_SECRET) {
    return false;
  }

  try {
    const payload = jwt.verify(msg.token, AUTH_SECRET, {
      algorithms: ['HS256'],
    });

    return (
      typeof payload === 'object' &&
      payload !== null &&
      typeof payload.exp === 'number' &&
      payload.roomId === msg.roomId
    );
  } catch {
    return false;
  }
}

function handleJoinRoom(ws: ClientSocket, msg: JoinRoomMessage): void {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }

  if (!isAuthorizedForRoom(msg)) {
    leaveCurrentRoom(ws);
    ws.close(1008, 'Unauthorized room access');
    return;
  }

  if (!isValidId(msg.roomId) || !isValidId(msg.peerId)) {
    return;
  }
  leaveCurrentRoom(ws);

  let room = rooms.get(msg.roomId);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) {
      console.warn(
        JSON.stringify({ event: 'room_limit_reached', maxRooms: MAX_ROOMS, roomId: msg.roomId.slice(0, 64) }),
      );
      ws.close(1013, 'Server room capacity reached');
      return;
    }
    room = new Map<string, ClientSocket>();
    rooms.set(msg.roomId, room);
  }

  const existingPeers = Array.from(room.keys()).filter((id) => id !== msg.peerId);
  const previous = room.get(msg.peerId);
  if (previous && previous !== ws) {
    ws.close(1008, 'Peer ID already in use');
    return;
  }
  if (!previous && room.size >= MAX_PEERS_PER_ROOM) {
    console.warn(
      JSON.stringify({
        event: 'peer_limit_reached',
        maxPeers: MAX_PEERS_PER_ROOM,
        roomId: msg.roomId.slice(0, 64),
      }),
    );
    ws.close(1013, 'Room peer capacity reached');
    return;
  }

  ws.roomId = msg.roomId;
  ws.peerId = msg.peerId;
  room.set(msg.peerId, ws);

  sendJson(ws, {
    type: 'room-peers',
    roomId: msg.roomId,
    peers: existingPeers,
  });

  for (const [id, peer] of room.entries()) {
    if (id !== msg.peerId) {
      sendJson(peer, {
        type: 'peer-joined',
        roomId: msg.roomId,
        peerId: msg.peerId,
      });
    }
  }
}

function handleSignal(ws: ClientSocket, msg: SignalMessage): void {
  if (!ws.roomId || !ws.peerId || !isValidId(msg.to)) {
    return;
  }
  if (!msg.data || typeof msg.data !== 'object') {
    return;
  }
  const room = rooms.get(ws.roomId);
  if (!room) {
    return;
  }
  const target = room.get(msg.to);
  if (!target) {
    return;
  }
  if (sendJson(target, { type: 'signal', from: ws.peerId, data: msg.data })) {
    relayedMessages++;
  }
}

const server = createServer((req, res) => {
  const pathname = (req.url ?? '').split('?')[0];
  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.method === 'GET' && pathname === '/metrics') {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(formatMetrics());
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD_BYTES });

wss.on('connection', (rawWs, req) => {
  if (ALLOWED_ORIGINS.size > 0) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (!ALLOWED_ORIGINS.has(origin)) {
      console.warn(JSON.stringify({ event: 'origin_rejected', origin: origin.slice(0, 128) }));
      rawWs.close(1008, 'Origin not allowed');
      return;
    }
  }
  const ws = rawWs as ClientSocket;
  const clientIp = getClientIp(req);
  if (!trackIpConnection(ws, clientIp)) {
    console.warn(
      JSON.stringify({ event: 'ip_connection_limit_reached', maxConnsPerIp: MAX_CONNS_PER_IP, ip: clientIp }),
    );
    ws.close(1008, 'Too many connections from IP');
    return;
  }
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    if (!checkRateLimit(ws)) {
      console.warn(
        JSON.stringify({
          event: 'rate_limit_exceeded',
          ip: ws.clientIp ?? 'unknown',
          windowMs: RATE_LIMIT_WINDOW_MS,
          maxMsgs: RATE_LIMIT_MAX_MSGS,
          ipMaxMsgs: RATE_LIMIT_IP_MAX_MSGS,
        }),
      );
      leaveCurrentRoom(ws);
      releaseIpConnection(ws);
      ws.close(1008, 'Rate limit exceeded');
      return;
    }
    let parsed: InboundMessage;
    try {
      parsed = JSON.parse(raw.toString()) as InboundMessage;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      return;
    }
    if (parsed.type === 'join-room') {
      handleJoinRoom(ws, parsed);
    } else if (parsed.type === 'signal') {
      handleSignal(ws, parsed);
    }
  });

  ws.on('close', () => {
    leaveCurrentRoom(ws);
    releaseIpConnection(ws);
  });

  ws.on('error', () => {
    leaveCurrentRoom(ws);
    releaseIpConnection(ws);
  });
});

const heartbeat = setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
  for (const [ip, timestamps] of ipMsgTimestamps.entries()) {
    const fresh = timestamps.filter((t) => t > cutoff);
    if (fresh.length === 0) {
      ipMsgTimestamps.delete(ip);
    } else if (fresh.length !== timestamps.length) {
      ipMsgTimestamps.set(ip, fresh);
    }
  }
  for (const rawWs of wss.clients) {
    const ws = rawWs as ClientSocket;
    if (!ws.isAlive) {
      leaveCurrentRoom(ws);
      releaseIpConnection(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
  clearInterval(heartbeat);
});

server.listen(PORT, () => {
  console.log(`Signaling server listening on port ${PORT}`);
});

let shuttingDown = false;

function gracefulShutdown(): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearInterval(heartbeat);

  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.close(1001, 'Server shutting down');
    } else if (client.readyState === WebSocket.CONNECTING) {
      client.terminate();
    }
  }

  wss.close(() => {
    server.close(() => {
      process.exit(0);
    });
    server.closeIdleConnections?.();
  });

  setTimeout(() => {
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
