import { decryptFramePayload, encryptFramePayload } from './crypto.js';

export const FRAME_STATE_VECTOR = 0x01;
export const FRAME_DELTA = 0x02;
export const FRAME_PRESENCE = 0x03;

export type FrameKind = 'state-vector' | 'delta' | 'presence';
export type TransportMode = 'auto' | 'webrtc' | 'broadcast' | 'ws-relay';

export interface TrafficEvent {
  direction: 'in' | 'out';
  kind: FrameKind;
  bytes: number;
  peerId: string;
  timestamp: number;
}

export interface SyncAdapter {
  getStateVector(): Promise<Uint8Array>;
  getDeltaForStateVector(remoteStateVector: Uint8Array): Promise<Uint8Array>;
  applyDelta(delta: Uint8Array): Promise<number>;
}

export interface TransportOptions {
  roomId: string;
  peerId: string;
  sync: SyncAdapter;
  signalingUrl?: string;
  wsRelayUrl?: string;
  mode?: TransportMode;
  iceServers?: RTCIceServer[];
  cryptoKey?: CryptoKey | null;
  onPresence?: (peerId: string, payload: unknown) => void;
  onPeersChange?: (peers: string[]) => void;
  onStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  onDecryptError?: (count: number) => void;
}

interface SignalPayload {
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

interface SignalingInbound {
  type: 'room-peers' | 'peer-joined' | 'peer-left' | 'signal';
  roomId?: string;
  peerId?: string;
  peers?: string[];
  from?: string;
  data?: SignalPayload;
}

interface BroadcastEnvelope {
  from: string;
  to?: string;
  kind: 'hello' | 'bye' | 'frame';
  frame?: ArrayBuffer;
}

interface PeerLink {
  peerId: string;
  pc: RTCPeerConnection;
  reliable: RTCDataChannel | null;
  unreliable: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingCandidates: RTCIceCandidateInit[];
}

interface QueuedDelivery {
  deliver: () => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function readViteEnv(): Record<string, string | undefined> {
  const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
  return meta.env ?? {};
}

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

const ICE_URL_SCHEME_RE = /^(?:stuns?|turns?):/i;

function isValidIceUrl(value: unknown): value is string {
  return typeof value === 'string' && ICE_URL_SCHEME_RE.test(value.trim());
}

function normalizeIceServerEntry(entry: unknown): RTCIceServer | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Record<string, unknown>;
  let normalizedUrls: string | string[];
  if (typeof record.urls === 'string') {
    const trimmed = record.urls.trim();
    if (!isValidIceUrl(trimmed)) {
      return null;
    }
    normalizedUrls = trimmed;
  } else if (Array.isArray(record.urls)) {
    const cleaned = record.urls
      .filter((u): u is string => isValidIceUrl(u))
      .map((u) => u.trim());
    if (cleaned.length === 0) {
      return null;
    }
    normalizedUrls = cleaned;
  } else {
    return null;
  }

  const server: RTCIceServer = { urls: normalizedUrls };
  if (typeof record.username === 'string' && record.username.length > 0) {
    server.username = record.username;
  }
  if (typeof record.credential === 'string' && record.credential.length > 0) {
    server.credential = record.credential;
  }
  return server;
}

export function parseIceServersJson(raw: string): RTCIceServer[] | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  const valid: RTCIceServer[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeIceServerEntry(candidate);
    if (normalized) {
      valid.push(normalized);
    }
  }
  return valid.length > 0 ? valid : null;
}

export function buildIceServersFromEnv(
  env: Record<string, string | undefined> = readViteEnv(),
): RTCIceServer[] {
  const iceJsonRaw = env.VITE_ICE_SERVERS;
  if (iceJsonRaw && iceJsonRaw.trim().length > 0) {
    const parsed = parseIceServersJson(iceJsonRaw);
    if (parsed) {
      return parsed;
    }
  }

  const servers: RTCIceServer[] = [];

  const stunRaw = env.VITE_STUN_URLS;
  if (stunRaw && stunRaw.trim().length > 0) {
    const urls = stunRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => isValidIceUrl(s));
    if (urls.length > 0) {
      servers.push({ urls });
    }
  }
  if (servers.length === 0) {
    servers.push(...DEFAULT_ICE_SERVERS.map((s) => ({ ...s })));
  }

  const turnUrl = env.VITE_TURN_URL?.trim();
  if (turnUrl && isValidIceUrl(turnUrl)) {
    const turnServer: RTCIceServer = { urls: turnUrl };
    if (env.VITE_TURN_USER) {
      turnServer.username = env.VITE_TURN_USER;
    }
    if (env.VITE_TURN_PASS) {
      turnServer.credential = env.VITE_TURN_PASS;
    }
    servers.push(turnServer);
  }

  return servers;
}

function encodeFrame(tag: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = tag;
  frame.set(payload, 1);
  return frame;
}

function tagToKind(tag: number): FrameKind | null {
  if (tag === FRAME_STATE_VECTOR) {
    return 'state-vector';
  }
  if (tag === FRAME_DELTA) {
    return 'delta';
  }
  if (tag === FRAME_PRESENCE) {
    return 'presence';
  }
  return null;
}

function shuffleInPlace<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
}

function readVarintBigInt(buf: Uint8Array, state: { pos: number }): bigint | null {
  let res = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (state.pos >= buf.byteLength) {
      return null;
    }
    const byte = buf[state.pos++];
    res |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return res;
    }
    shift += 7n;
  }
  return null;
}

function writeVarintBigInt(out: number[], value: bigint): void {
  let v = value;
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}

function decodeStateVectorBytes(buf: Uint8Array): Map<bigint, number> | null {
  if (buf.byteLength === 0) {
    return new Map();
  }
  const state = { pos: 0 };
  const count = readVarintBigInt(buf, state);
  if (count === null) {
    return null;
  }
  const map = new Map<bigint, number>();
  for (let i = 0n; i < count; i += 1n) {
    const cid = readVarintBigInt(buf, state);
    const clk = readVarintBigInt(buf, state);
    if (cid === null || clk === null) {
      return null;
    }
    map.set(cid, Number(clk));
  }
  return state.pos === buf.byteLength ? map : null;
}

function encodeStateVectorMap(map: Map<bigint, number>): Uint8Array {
  const out: number[] = [];
  writeVarintBigInt(out, BigInt(map.size));
  for (const [cid, clk] of map.entries()) {
    writeVarintBigInt(out, cid);
    writeVarintBigInt(out, BigInt(clk));
  }
  return new Uint8Array(out);
}

function svHasNewerOps(remote: Map<bigint, number>, local: Map<bigint, number>): boolean {
  for (const [cid, rClk] of remote.entries()) {
    const lClk = local.get(cid);
    if (lClk === undefined || rClk > lClk) {
      return true;
    }
  }
  return false;
}

export class P2PTransport {
  private readonly roomId: string;
  private readonly peerId: string;
  private readonly sync: SyncAdapter;
  private readonly signalingUrl?: string;
  private readonly wsRelayUrl?: string;
  private readonly mode: TransportMode;
  private readonly iceServers: RTCIceServer[];
  private readonly cryptoKey: CryptoKey | null;
  private readonly onPresence?: (peerId: string, payload: unknown) => void;
  private readonly onPeersChange?: (peers: string[]) => void;
  private readonly onStatusChange?: (status: 'disconnected' | 'connecting' | 'connected') => void;
  private readonly onDecryptError?: (count: number) => void;

  private ws: WebSocket | null = null;
  private relayWs: WebSocket | null = null;
  private bc: BroadcastChannel | null = null;
  private readonly peers = new Map<string, PeerLink>();
  private readonly knownPeers = new Set<string>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly broadcastPeers = new Set<string>();
  private readonly peerStateVectors = new Map<string, Map<bigint, number>>();
  private readonly lastSvReplyAt = new Map<string, number>();
  private readonly signalQueues = new Map<string, Promise<void>>();
  private readonly chunkAssemblies = new Map<string, { total: number; received: number; parts: (Uint8Array | null)[]; createdAt: number }>();
  private nextChunkMsgId = 1;
  private signalingReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalingReconnectDelayMs = 1000;
  private readonly trafficListeners = new Set<(event: TrafficEvent) => void>();

  private offline = false;
  private latencyMs = 0;
  private reorderEnabled = false;
  private dropRate = 0;
  private reorderBuffer: QueuedDelivery[] = [];
  private reorderTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private decryptFailures = 0;

  constructor(options: TransportOptions) {
    this.roomId = options.roomId;
    this.peerId = options.peerId;
    this.sync = options.sync;
    this.signalingUrl = options.signalingUrl;
    this.wsRelayUrl = options.wsRelayUrl;
    this.mode = options.mode ?? 'auto';
    this.iceServers = options.iceServers ?? buildIceServersFromEnv();
    this.cryptoKey = options.cryptoKey ?? null;
    this.onPresence = options.onPresence;
    this.onPeersChange = options.onPeersChange;
    this.onStatusChange = options.onStatusChange;
    this.onDecryptError = options.onDecryptError;
  }

  onTraffic(listener: (event: TrafficEvent) => void): () => void {
    this.trafficListeners.add(listener);
    return () => {
      this.trafficListeners.delete(listener);
    };
  }

  setOffline(offline: boolean): void {
    const wasOffline = this.offline;
    this.offline = offline;
    if (offline && !wasOffline) {
      // Simulate a real network drop for WebRTC peers: tear the peer
      // connections down but remember who was in the room so going back
      // online re-establishes them and re-runs state-vector delta sync.
      for (const remoteId of Array.from(this.reconnectTimers.keys())) {
        this.clearReconnectTimer(remoteId);
      }
      for (const [remoteId, link] of Array.from(this.peers.entries())) {
        this.peers.delete(remoteId);
        this.peerStateVectors.delete(remoteId);
        this.lastSvReplyAt.delete(remoteId);
        this.closePeerLink(link);
      }
      this.notifyPeersChanged();
      return;
    }
    if (wasOffline && !offline && !this.closed) {
      // WebRTC peers re-sync on channel reopen via reconnectPeer; the
      // broadcast sync covers BroadcastChannel and relay peers only, so
      // nobody gets the state vector twice.
      void this.syncAllPeers(this.knownPeers);
      for (const remoteId of this.knownPeers) {
        this.reconnectPeer(remoteId, true);
      }
    }
  }

  setLatencyMs(ms: number): void {
    if (!Number.isFinite(ms)) {
      return;
    }
    this.latencyMs = Math.max(0, Math.min(2000, ms));
  }

  setReorderEnabled(enabled: boolean): void {
    this.reorderEnabled = enabled;
    if (!enabled) {
      this.flushReorderBuffer();
    }
  }

  setDropRate(rate: number): void {
    if (!Number.isFinite(rate)) {
      return;
    }
    this.dropRate = Math.max(0, Math.min(1, rate));
  }

  getConnectedPeers(): string[] {
    const ids = new Set<string>(this.broadcastPeers);
    if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
      ids.add('ws-relay');
    }
    for (const [id, link] of this.peers.entries()) {
      if (link.reliable?.readyState === 'open') {
        ids.add(id);
      }
    }
    return Array.from(ids);
  }

  getDecryptFailures(): number {
    return this.decryptFailures;
  }

  getSafeFrontier(localSvBytes?: Uint8Array): Uint8Array {
    const localMap = localSvBytes ? decodeStateVectorBytes(localSvBytes) : null;
    if (this.peerStateVectors.size === 0) {
      return localSvBytes ?? new Uint8Array(0);
    }
    const vectors: Map<bigint, number>[] = [];
    if (localMap) {
      vectors.push(localMap);
    }
    for (const sv of this.peerStateVectors.values()) {
      vectors.push(sv);
    }
    if (vectors.length === 0) {
      return new Uint8Array(0);
    }
    const minSv = new Map<bigint, number>();
    for (const [cid, clk] of vectors[0].entries()) {
      let minClk = clk;
      let presentInAll = true;
      for (let i = 1; i < vectors.length; i += 1) {
        const otherClk = vectors[i].get(cid);
        if (otherClk === undefined) {
          presentInAll = false;
          break;
        }
        if (otherClk < minClk) {
          minClk = otherClk;
        }
      }
      if (presentInAll) {
        minSv.set(cid, minClk);
      }
    }
    return encodeStateVectorMap(minSv);
  }

  connect(): void {
    this.closed = false;
    this.onStatusChange?.('connecting');

    if (this.mode === 'ws-relay') {
      const targetUrl = this.wsRelayUrl ?? this.signalingUrl;
      if (targetUrl) {
        this.initWsRelay(targetUrl);
      } else {
        this.onStatusChange?.('disconnected');
      }
      return;
    }

    if (this.mode === 'broadcast' || (this.mode === 'auto' && typeof BroadcastChannel !== 'undefined')) {
      this.initBroadcastChannel();
    }

    if (this.mode !== 'broadcast' && this.signalingUrl) {
      this.initSignaling(this.signalingUrl);
    } else if (this.bc) {
      this.onStatusChange?.('connected');
    }
  }

  disconnect(): void {
    this.closed = true;
    this.flushReorderBuffer();
    if (this.signalingReconnectTimer !== null) {
      clearTimeout(this.signalingReconnectTimer);
      this.signalingReconnectTimer = null;
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    if (this.relayWs) {
      this.relayWs.close();
      this.relayWs = null;
    }
    if (this.bc) {
      try {
        this.bc.postMessage({ from: this.peerId, kind: 'bye' } satisfies BroadcastEnvelope);
      } catch {
      }
      this.bc.close();
      this.bc = null;
    }
    for (const link of this.peers.values()) {
      this.closePeerLink(link);
    }
    this.peers.clear();
    this.knownPeers.clear();
    for (const remoteId of Array.from(this.reconnectTimers.keys())) {
      this.clearReconnectTimer(remoteId);
    }
    this.reconnectAttempts.clear();
    this.broadcastPeers.clear();
    this.peerStateVectors.clear();
    this.lastSvReplyAt.clear();
    this.signalQueues.clear();
    this.chunkAssemblies.clear();
    this.notifyPeersChanged();
    this.onStatusChange?.('disconnected');
  }

  broadcastDelta(delta: Uint8Array): void {
    if (delta.byteLength === 0) {
      return;
    }
    void this.encryptAndSendAll(FRAME_DELTA, delta, 'delta', true);
  }

  broadcastPresence(payload: unknown): void {
    const enriched =
      payload && typeof payload === 'object'
        ? { ...(payload as Record<string, unknown>), peerId: this.peerId }
        : { value: payload, peerId: this.peerId };
    const jsonBytes = textEncoder.encode(JSON.stringify(enriched));
    void this.encryptAndSendAll(FRAME_PRESENCE, jsonBytes, 'presence', false);
  }

  private async encryptTaggedFrame(tag: number, payload: Uint8Array): Promise<Uint8Array | null> {
    if (!this.cryptoKey) {
      return null;
    }
    const aad = new Uint8Array([tag]);
    const body = await encryptFramePayload(this.cryptoKey, payload, aad);
    return encodeFrame(tag, body);
  }

  private async encryptAndSendAll(
    tag: number,
    payload: Uint8Array,
    kind: FrameKind,
    reliable: boolean,
    excludePeers?: ReadonlySet<string>,
  ): Promise<void> {
    const frame = await this.encryptTaggedFrame(tag, payload);
    if (!frame || this.closed) {
      return;
    }
    this.sendFrameToAll(frame, kind, reliable, excludePeers);
  }

  async syncAllPeers(excludePeers?: ReadonlySet<string>): Promise<void> {
    if (this.offline || this.closed) {
      return;
    }
    const sv = await this.sync.getStateVector();
    await this.encryptAndSendAll(FRAME_STATE_VECTOR, sv, 'state-vector', true, excludePeers);
  }

  private emitTraffic(direction: 'in' | 'out', kind: FrameKind, bytes: number, peerId: string): void {
    const event: TrafficEvent = {
      direction,
      kind,
      bytes,
      peerId,
      timestamp: Date.now(),
    };
    for (const listener of this.trafficListeners) {
      listener(event);
    }
  }

  private initBroadcastChannel(): void {
    if (this.bc || typeof BroadcastChannel === 'undefined') {
      return;
    }
    this.bc = new BroadcastChannel(`crdt-studio:${this.roomId}`);
    this.bc.onmessage = (event: MessageEvent<BroadcastEnvelope>) => {
      const msg = event.data;
      if (!msg || msg.from === this.peerId) {
        return;
      }
      if (msg.to && msg.to !== this.peerId) {
        return;
      }
      if (msg.kind === 'bye') {
        if (this.broadcastPeers.delete(msg.from)) {
          this.peerStateVectors.delete(msg.from);
          this.lastSvReplyAt.delete(msg.from);
          this.notifyPeersChanged();
        }
        return;
      }
      if (this.offline) {
        return;
      }
      if (msg.kind === 'hello') {
        const isNew = !this.broadcastPeers.has(msg.from);
        this.broadcastPeers.add(msg.from);
        if (isNew) {
          this.notifyPeersChanged();
          this.postBroadcast({ from: this.peerId, to: msg.from, kind: 'hello' });
          void this.syncPeer(msg.from).catch(() => undefined);
        }
        return;
      }
      if (msg.kind === 'frame' && msg.frame) {
        if (!this.broadcastPeers.has(msg.from)) {
          this.broadcastPeers.add(msg.from);
          this.notifyPeersChanged();
        }
        this.handleInboundRaw(msg.from, new Uint8Array(msg.frame));
      }
    };
    this.postBroadcast({ from: this.peerId, kind: 'hello' });
  }

  private postBroadcast(envelope: BroadcastEnvelope): void {
    if (!this.bc || this.closed || this.offline) {
      return;
    }
    this.bc.postMessage(envelope);
  }

  private initWsRelay(url: string): void {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.relayWs = ws;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.onStatusChange?.('connected');
      this.notifyPeersChanged();
      void this.syncAllPeers();
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.handleInboundRaw('ws-relay', new Uint8Array(event.data));
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          this.handleInboundRaw('ws-relay', new Uint8Array(buf));
        });
      }
    };

    ws.onclose = () => {
      if (this.relayWs === ws) {
        this.relayWs = null;
      }
      this.notifyPeersChanged();
      if (!this.closed) {
        this.onStatusChange?.('disconnected');
      }
    };

    ws.onerror = () => {
      this.notifyPeersChanged();
      if (!this.closed) {
        this.onStatusChange?.('disconnected');
      }
    };
  }

  private initSignaling(url: string): void {
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.signalingReconnectDelayMs = 1000;
      ws.send(JSON.stringify({ type: 'join-room', roomId: this.roomId, peerId: this.peerId }));
      if (this.getConnectedPeers().length > 0) {
        this.onStatusChange?.('connected');
      }
    };

    ws.onmessage = (event) => {
      let msg: SignalingInbound;
      try {
        msg = JSON.parse(String(event.data)) as SignalingInbound;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') {
        return;
      }
      if (msg.type === 'room-peers' && Array.isArray(msg.peers)) {
        for (const remoteId of msg.peers) {
          if (typeof remoteId === 'string' && remoteId !== this.peerId) {
            this.knownPeers.add(remoteId);
            // Signaling (re)join: revive dead links, and re-exchange state
            // vectors on healthy ones so ops missed during the drop sync.
            this.reconnectPeer(remoteId, false);
          }
        }
      } else if (msg.type === 'peer-joined' && typeof msg.peerId === 'string' && msg.peerId !== this.peerId) {
        this.knownPeers.add(msg.peerId);
        void this.ensurePeerConnection(msg.peerId, this.peerId < msg.peerId).catch(() => undefined);
      } else if (msg.type === 'peer-left' && typeof msg.peerId === 'string') {
        this.knownPeers.delete(msg.peerId);
        this.clearReconnectTimer(msg.peerId);
        this.reconnectAttempts.delete(msg.peerId);
        this.peerStateVectors.delete(msg.peerId);
        this.lastSvReplyAt.delete(msg.peerId);
        this.signalQueues.delete(msg.peerId);
        const link = this.peers.get(msg.peerId);
        if (link) {
          this.closePeerLink(link);
          this.peers.delete(msg.peerId);
          this.notifyPeersChanged();
        }
      } else if (msg.type === 'signal' && typeof msg.from === 'string' && msg.data && typeof msg.data === 'object') {
        const fromId = msg.from;
        const signalData = msg.data;
        const prev = this.signalQueues.get(fromId) ?? Promise.resolve();
        const next = prev
          .then(() => this.handleSignal(fromId, signalData))
          .catch(() => undefined);
        this.signalQueues.set(fromId, next);
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (!this.closed && !this.bc) {
        this.onStatusChange?.(this.getConnectedPeers().length > 0 ? 'connected' : 'disconnected');
      }
      if (!this.closed && this.signalingReconnectTimer === null) {
        const delay = this.signalingReconnectDelayMs;
        this.signalingReconnectDelayMs = Math.min(30000, delay * 2);
        this.signalingReconnectTimer = setTimeout(() => {
          this.signalingReconnectTimer = null;
          if (!this.closed && !this.ws && this.signalingUrl) {
            this.initSignaling(this.signalingUrl);
          }
        }, delay);
      }
    };

    ws.onerror = () => {
      if (!this.bc && this.getConnectedPeers().length === 0) {
        this.onStatusChange?.('disconnected');
      }
    };
  }

  private sendSignal(to: string, data: SignalPayload): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'signal', to, from: this.peerId, data }));
    }
  }

  private clearReconnectTimer(remoteId: string): void {
    const timer = this.reconnectTimers.get(remoteId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.reconnectTimers.delete(remoteId);
    }
  }

  private isLinkOpen(link: PeerLink | undefined): boolean {
    return link?.reliable?.readyState === 'open';
  }

  // Re-establish a WebRTC link after a drop. A healthy link only re-runs
  // state-vector exchange; a dead one is recreated. The deterministic
  // initiator (smaller peerId) offers on recovery so both sides do not
  // offer at once, unless forceOffer is set (this side just came back
  // online and the other side may simply be waiting). Perfect negotiation
  // in handleSignal resolves any remaining glare.
  private reconnectPeer(remoteId: string, forceOffer: boolean, forceRecreate = false): void {
    if (this.closed || this.offline || !this.knownPeers.has(remoteId)) {
      return;
    }
    const existing = this.peers.get(remoteId);
    if (this.isLinkOpen(existing)) {
      this.clearReconnectTimer(remoteId);
      this.reconnectAttempts.delete(remoteId);
      void this.syncPeer(remoteId).catch(() => undefined);
      return;
    }
    if (
      existing &&
      !forceOffer &&
      !forceRecreate &&
      (existing.pc.connectionState === 'connecting' || existing.pc.connectionState === 'new')
    ) {
      return;
    }
    if (existing) {
      this.peers.delete(remoteId);
      this.peerStateVectors.delete(remoteId);
      this.lastSvReplyAt.delete(remoteId);
      this.closePeerLink(existing);
      this.notifyPeersChanged();
    }
    const initiator = forceOffer || this.peerId < remoteId;
    void this.ensurePeerConnection(remoteId, initiator).catch(() => undefined);
    if (initiator) {
      this.schedulePeerReconnect(remoteId, 5000);
    }
  }

  private schedulePeerReconnect(remoteId: string, delayMs?: number): void {
    if (this.closed || this.offline || !this.knownPeers.has(remoteId)) {
      return;
    }
    if (this.reconnectTimers.has(remoteId)) {
      return;
    }
    const attempt = (this.reconnectAttempts.get(remoteId) ?? 0) + 1;
    this.reconnectAttempts.set(remoteId, attempt);
    const delay = delayMs ?? Math.min(10000, 500 * 2 ** (attempt - 1));
    if (this.getConnectedPeers().length === 0) {
      this.onStatusChange?.('connecting');
    }
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(remoteId);
      if (this.closed || this.offline || !this.knownPeers.has(remoteId)) {
        return;
      }
      if (this.isLinkOpen(this.peers.get(remoteId))) {
        this.reconnectAttempts.delete(remoteId);
        return;
      }
      // Only the initiator re-offers; the other side drops its stale link
      // and waits for that offer, which handleSignal turns into an answer.
      // The initiator keeps retrying with backoff until the channel opens,
      // so a peer that is still offline is picked up when it returns.
      this.reconnectPeer(remoteId, false, true);
      if (this.peerId < remoteId && !this.isLinkOpen(this.peers.get(remoteId))) {
        this.schedulePeerReconnect(remoteId);
      }
    }, delay);
    this.reconnectTimers.set(remoteId, timer);
  }

  private async ensurePeerConnection(remoteId: string, initiator: boolean): Promise<PeerLink> {
    const existing = this.peers.get(remoteId);
    if (existing) {
      return existing;
    }

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const link: PeerLink = {
      peerId: remoteId,
      pc,
      reliable: null,
      unreliable: null,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
    };
    this.peers.set(remoteId, link);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(remoteId, { candidate: event.candidate.toJSON() });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(remoteId) !== link) {
        return;
      }
      if (pc.connectionState === 'connected') {
        this.clearReconnectTimer(remoteId);
        this.reconnectAttempts.delete(remoteId);
        return;
      }
      if (pc.connectionState === 'disconnected') {
        // Transient drops often recover on their own; give ICE a grace
        // period before tearing the link down and re-offering.
        this.schedulePeerReconnect(remoteId, 3000);
        return;
      }
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.peerStateVectors.delete(remoteId);
        this.lastSvReplyAt.delete(remoteId);
        this.closePeerLink(link);
        this.peers.delete(remoteId);
        this.notifyPeersChanged();
        this.schedulePeerReconnect(remoteId);
      }
    };

    pc.ondatachannel = (event) => {
      this.attachDataChannel(link, event.channel);
    };

    if (initiator) {
      const reliable = pc.createDataChannel('crdt', { ordered: true });
      const unreliable = pc.createDataChannel('presence', { ordered: false, maxRetransmits: 0 });
      this.attachDataChannel(link, reliable);
      this.attachDataChannel(link, unreliable);

      try {
        link.makingOffer = true;
        const offer = await pc.createOffer();
        if (this.closed || pc.connectionState === 'closed') {
          return link;
        }
        await pc.setLocalDescription(offer);
        if (!this.closed && pc.localDescription) {
          this.sendSignal(remoteId, { sdp: pc.localDescription.toJSON() });
          this.schedulePeerReconnect(remoteId, 5000);
        }
      } catch {
      } finally {
        link.makingOffer = false;
      }
    }

    return link;
  }

  private attachDataChannel(link: PeerLink, channel: RTCDataChannel): void {
    channel.binaryType = 'arraybuffer';
    if (channel.label === 'crdt') {
      if (link.reliable && link.reliable !== channel) {
        try {
          link.reliable.close();
        } catch {
        }
      }
      link.reliable = channel;
    } else if (channel.label === 'presence') {
      if (link.unreliable && link.unreliable !== channel) {
        try {
          link.unreliable.close();
        } catch {
        }
      }
      link.unreliable = channel;
    }

    channel.onopen = () => {
      if (channel === link.reliable) {
        this.clearReconnectTimer(link.peerId);
        this.reconnectAttempts.delete(link.peerId);
        this.onStatusChange?.('connected');
        this.notifyPeersChanged();
        // State-vector exchange on every (re)open: the peer replies with
        // only the binary ops this side is missing, and vice versa.
        void this.syncPeer(link.peerId).catch(() => undefined);
      }
    };

    channel.onclose = () => {
      if (channel === link.reliable && this.peers.get(link.peerId) === link) {
        this.peerStateVectors.delete(link.peerId);
        this.lastSvReplyAt.delete(link.peerId);
        this.notifyPeersChanged();
        if (link.pc.connectionState !== 'connected') {
          this.schedulePeerReconnect(link.peerId);
        }
      }
    };

    channel.onmessage = (event) => {
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this.handleInboundRaw(link.peerId, new Uint8Array(data));
      } else if (data instanceof Uint8Array) {
        this.handleInboundRaw(link.peerId, data);
      }
    };
  }

  private async handleSignal(remoteId: string, data: SignalPayload): Promise<void> {
    if (this.closed || this.offline) {
      // The initiator's reconnect watchdog re-offers with backoff, and
      // coming back online re-offers immediately, so dropping signals
      // while offline loses nothing.
      return;
    }
    this.knownPeers.add(remoteId);
    const link = await this.ensurePeerConnection(remoteId, false);
    const { pc } = link;
    const polite = this.peerId < remoteId;

    if (data.sdp) {
      const offerCollision =
        data.sdp.type === 'offer' && (link.makingOffer || pc.signalingState !== 'stable');
      link.ignoreOffer = !polite && offerCollision;
      if (link.ignoreOffer) {
        return;
      }

      if (offerCollision) {
        await pc.setLocalDescription({ type: 'rollback' });
      }
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      for (const candidate of link.pendingCandidates.splice(0)) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
        }
      }

      if (data.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) {
          this.sendSignal(remoteId, { sdp: pc.localDescription.toJSON() });
        }
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch {
          if (!link.ignoreOffer) {
            throw new Error('Failed to add ICE candidate');
          }
        }
      } else {
        link.pendingCandidates.push(data.candidate);
      }
    }
  }

  private closePeerLink(link: PeerLink): void {
    try {
      link.reliable?.close();
      link.unreliable?.close();
      link.pc.close();
    } catch {
      return;
    }
  }

  private notifyPeersChanged(): void {
    this.onPeersChange?.(this.getConnectedPeers());
  }

  private async syncPeer(peerId: string): Promise<void> {
    if (this.offline || this.closed) {
      return;
    }
    const sv = await this.sync.getStateVector();
    const frame = await this.encryptTaggedFrame(FRAME_STATE_VECTOR, sv);
    if (!frame || this.closed) {
      return;
    }
    this.sendFrameToPeer(peerId, frame, 'state-vector', true);
  }

  private sendFrameToAll(
    frame: Uint8Array,
    kind: FrameKind,
    reliable: boolean,
    excludePeers?: ReadonlySet<string>,
  ): void {
    const targets = this.getConnectedPeers();
    for (const peerId of targets) {
      if (excludePeers?.has(peerId)) {
        continue;
      }
      this.sendFrameToPeer(peerId, frame, kind, reliable);
    }
  }

  private sendFrameToPeer(peerId: string, frame: Uint8Array, kind: FrameKind, reliable: boolean): void {
    if (this.offline || this.closed) {
      return;
    }
    if (this.dropRate > 0 && Math.random() < this.dropRate) {
      return;
    }

    const deliver = () => {
      if (this.offline || this.closed) {
        return;
      }
      if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN && peerId === 'ws-relay') {
        const copy = frame.slice();
        this.relayWs.send(copy.buffer);
        this.emitTraffic('out', kind, copy.byteLength, peerId);
        return;
      }
      const rtcLink = this.peers.get(peerId);
      const rtcChannel = reliable ? rtcLink?.reliable : (rtcLink?.unreliable ?? rtcLink?.reliable);
      if (rtcChannel && rtcChannel.readyState === 'open') {
        this.sendRtcFrame(rtcChannel, frame);
        this.emitTraffic('out', kind, frame.byteLength, peerId);
        return;
      }
      if (this.bc && this.broadcastPeers.has(peerId)) {
        const copy = frame.slice();
        this.postBroadcast({ from: this.peerId, to: peerId, kind: 'frame', frame: copy.buffer });
        this.emitTraffic('out', kind, copy.byteLength, peerId);
      }
    };

    this.scheduleChaosDelivery(deliver);
  }

  private scheduleChaosDelivery(deliver: () => void): void {
    const runWithLatency = () => {
      if (this.latencyMs > 0) {
        setTimeout(deliver, this.latencyMs);
      } else {
        deliver();
      }
    };

    if (!this.reorderEnabled) {
      runWithLatency();
      return;
    }

    this.reorderBuffer.push({ deliver: runWithLatency });
    if (this.reorderBuffer.length >= 4) {
      this.flushReorderBuffer();
      return;
    }
    if (this.reorderTimer === null) {
      this.reorderTimer = setTimeout(() => {
        this.flushReorderBuffer();
      }, 50);
    }
  }

  private flushReorderBuffer(): void {
    if (this.reorderTimer !== null) {
      clearTimeout(this.reorderTimer);
      this.reorderTimer = null;
    }
    if (this.reorderBuffer.length === 0) {
      return;
    }
    const batch = this.reorderBuffer.splice(0);
    shuffleInPlace(batch);
    for (const item of batch) {
      item.deliver();
    }
  }

  private sendRtcFrame(channel: RTCDataChannel, frame: Uint8Array): void {
    const MAX_CHUNK_BYTES = 16384;
    const FRAME_CHUNK_TAG = 0x04;
    if (frame.byteLength <= MAX_CHUNK_BYTES) {
      try {
        channel.send(frame.slice().buffer);
      } catch {
        return;
      }
      return;
    }
    const payloadBudget = MAX_CHUNK_BYTES - 9;
    const total = Math.ceil(frame.byteLength / payloadBudget);
    if (total > 4096) {
      return;
    }
    const msgId = this.nextChunkMsgId++;
    for (let i = 0; i < total; i += 1) {
      const start = i * payloadBudget;
      const end = Math.min(frame.byteLength, start + payloadBudget);
      const chunk = new Uint8Array(9 + (end - start));
      chunk[0] = FRAME_CHUNK_TAG;
      const view = new DataView(chunk.buffer);
      view.setUint32(1, msgId >>> 0, true);
      view.setUint16(5, i, true);
      view.setUint16(7, total, true);
      chunk.set(frame.subarray(start, end), 9);
      try {
        channel.send(chunk.buffer);
      } catch {
        return;
      }
    }
  }

  private reassembleChunk(peerId: string, frame: Uint8Array): Uint8Array | null {
    if (frame.byteLength < 9) {
      return null;
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const msgId = view.getUint32(1, true);
    const index = view.getUint16(5, true);
    const total = view.getUint16(7, true);
    if (total === 0 || total > 4096 || index >= total) {
      return null;
    }
    const now = Date.now();
    for (const [k, entry] of this.chunkAssemblies.entries()) {
      if (now - entry.createdAt > 30000) {
        this.chunkAssemblies.delete(k);
      }
    }
    const key = `${peerId}:${msgId}`;
    let entry = this.chunkAssemblies.get(key);
    if (!entry) {
      if (this.chunkAssemblies.size >= 64) {
        return null;
      }
      entry = { total, received: 0, parts: new Array<Uint8Array | null>(total).fill(null), createdAt: now };
      this.chunkAssemblies.set(key, entry);
    }
    if (entry.total !== total || entry.parts[index] !== null) {
      return null;
    }
    entry.parts[index] = frame.slice(9);
    entry.received += 1;
    if (entry.received < entry.total) {
      return null;
    }
    this.chunkAssemblies.delete(key);
    let totalLen = 0;
    for (const p of entry.parts) {
      totalLen += p?.byteLength ?? 0;
    }
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const p of entry.parts) {
      if (p) {
        merged.set(p, offset);
        offset += p.byteLength;
      }
    }
    return merged;
  }

  private handleInboundRaw(peerId: string, frame: Uint8Array): void {
    if (frame.byteLength > 0 && frame[0] === 0x04) {
      const assembled = this.reassembleChunk(peerId, frame);
      if (!assembled) {
        return;
      }
      void this.processInboundRaw(peerId, assembled).catch(() => undefined);
      return;
    }
    void this.processInboundRaw(peerId, frame).catch(() => undefined);
  }

  private async processInboundRaw(peerId: string, frame: Uint8Array): Promise<void> {
    if (this.offline || this.closed || frame.byteLength === 0) {
      return;
    }
    const tag = frame[0];
    const kind = tagToKind(tag);
    if (!kind) {
      return;
    }
    const rawPayload = frame.subarray(1);
    this.emitTraffic('in', kind, frame.byteLength, peerId);

    if (!this.cryptoKey) {
      this.decryptFailures += 1;
      this.onDecryptError?.(this.decryptFailures);
      return;
    }
    const payload = await decryptFramePayload(this.cryptoKey, rawPayload, new Uint8Array([tag]));
    if (!payload) {
      this.decryptFailures += 1;
      this.onDecryptError?.(this.decryptFailures);
      return;
    }
    if (this.closed || this.offline) {
      return;
    }

    if (tag === FRAME_STATE_VECTOR) {
      await this.handleInboundStateVector(peerId, payload);
    } else if (tag === FRAME_DELTA) {
      await this.sync.applyDelta(payload);
    } else if (tag === FRAME_PRESENCE) {
      try {
        const parsed = JSON.parse(textDecoder.decode(payload)) as unknown;
        const senderId =
          parsed &&
          typeof parsed === 'object' &&
          typeof (parsed as { peerId?: unknown }).peerId === 'string' &&
          (parsed as { peerId: string }).peerId.length > 0
            ? (parsed as { peerId: string }).peerId
            : peerId;
        this.onPresence?.(senderId, parsed);
      } catch {
        return;
      }
    }
  }

  private async handleInboundStateVector(peerId: string, remoteSv: Uint8Array): Promise<void> {
    const parsedSv = decodeStateVectorBytes(remoteSv);
    if (parsedSv) {
      this.peerStateVectors.set(peerId, parsedSv);
    }
    const delta = await this.sync.getDeltaForStateVector(remoteSv);
    if (delta.byteLength > 0 && !this.closed) {
      const frame = await this.encryptTaggedFrame(FRAME_DELTA, delta);
      if (frame && !this.closed) {
        this.sendFrameToPeer(peerId, frame, 'delta', true);
      }
    }
    if (parsedSv && !this.closed && !this.offline) {
      const localSvBytes = await this.sync.getStateVector();
      const localMap = decodeStateVectorBytes(localSvBytes);
      if (localMap && svHasNewerOps(parsedSv, localMap)) {
        const now = Date.now();
        const prev = this.lastSvReplyAt.get(peerId) ?? 0;
        if (now - prev >= 500) {
          this.lastSvReplyAt.set(peerId, now);
          const svFrame = await this.encryptTaggedFrame(FRAME_STATE_VECTOR, localSvBytes);
          if (svFrame && !this.closed && !this.offline) {
            this.sendFrameToPeer(peerId, svFrame, 'state-vector', true);
          }
        }
      }
    }
  }
}
