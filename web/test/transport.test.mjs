import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ICE_SERVERS,
  FRAME_DELTA,
  FRAME_STATE_VECTOR,
  P2PTransport,
  buildIceServersFromEnv,
  parseIceServersJson,
} from '../.test-dist/net/transport.js';
import {
  decryptFramePayload,
  encryptFramePayload,
  generateRoomKey,
} from '../.test-dist/net/crypto.js';

class FakeDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this.binaryType = 'blob';
    this.sent = [];
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
  }

  send(data) {
    this.sent.push(new Uint8Array(data));
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }

  open() {
    this.readyState = 'open';
    this.onopen?.();
  }
}

class FakePeerConnection {
  static instances = [];

  constructor() {
    this.connectionState = 'new';
    this.signalingState = 'stable';
    this.localDescription = null;
    this.remoteDescription = null;
    this.channels = [];
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.ondatachannel = null;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label) {
    const channel = new FakeDataChannel(label);
    this.channels.push(channel);
    return channel;
  }

  async createOffer() {
    return { type: 'offer', sdp: 'fake-offer' };
  }

  async createAnswer() {
    return { type: 'answer', sdp: 'fake-answer' };
  }

  async setLocalDescription(desc) {
    if (desc.type === 'rollback') {
      this.signalingState = 'stable';
      this.localDescription = null;
      return;
    }
    this.localDescription = {
      type: desc.type,
      sdp: desc.sdp,
      toJSON: () => ({ type: desc.type, sdp: desc.sdp }),
    };
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  async addIceCandidate() {}

  close() {
    this.connectionState = 'closed';
  }
}

class FakeWebSocket {
  static OPEN = 1;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
  }

  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

globalThis.RTCPeerConnection = FakePeerConnection;
globalThis.RTCSessionDescription = class {
  constructor(init) {
    Object.assign(this, init);
  }
};
globalThis.RTCIceCandidate = class {
  constructor(init) {
    Object.assign(this, init);
  }
};
globalThis.WebSocket = FakeWebSocket;

const flush = async () => {
  // WebCrypto operations resolve off-thread; give the encrypt/decrypt
  // chains in the transport real time to settle. setImmediate is not
  // mocked, so this also works under mock timers.
  const start = Date.now();
  while (Date.now() - start < 100) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

async function makeTransport(peerId, { delta = new Uint8Array([9, 9]) } = {}) {
  FakePeerConnection.instances = [];
  FakeWebSocket.instances = [];
  const key = await generateRoomKey();
  const calls = { deltaFor: [], applied: [] };
  const localSv = new Uint8Array([1, 7, 3]);
  const transport = new P2PTransport({
    roomId: 'room-1',
    peerId,
    mode: 'webrtc',
    signalingUrl: 'ws://127.0.0.1:8080',
    iceServers: [],
    cryptoKey: key,
    sync: {
      getStateVector: async () => localSv.slice(),
      getDeltaForStateVector: async (remoteSv) => {
        calls.deltaFor.push(remoteSv.slice());
        return delta.slice();
      },
      applyDelta: async (bytes) => {
        calls.applied.push(bytes.slice());
        return 1;
      },
    },
  });
  transport.connect();
  const ws = FakeWebSocket.instances[0];
  ws.onopen();
  return { transport, ws, key, calls, localSv };
}

async function decodeSent(key, channel) {
  const frames = [];
  for (const frame of channel.sent) {
    const payload = await decryptFramePayload(key, frame.subarray(1), new Uint8Array([frame[0]]));
    frames.push({ tag: frame[0], payload });
  }
  return frames;
}

async function inboundFrame(key, tag, payload) {
  const body = await encryptFramePayload(key, payload, new Uint8Array([tag]));
  const frame = new Uint8Array(1 + body.byteLength);
  frame[0] = tag;
  frame.set(body, 1);
  return frame;
}

test('channel open exchanges state vector, inbound vector replies with only the missing delta, failure reconnects and re-syncs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { transport, ws, key, calls, localSv } = await makeTransport('peer-a');

  ws.receive({ type: 'room-peers', peers: ['peer-b'] });
  await flush();
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(ws.sent.filter((m) => m.type === 'signal' && m.data.sdp?.type === 'offer').length, 1);

  const channel = FakePeerConnection.instances[0].channels.find((c) => c.label === 'crdt');
  channel.open();
  await flush();
  let frames = await decodeSent(key, channel);
  assert.deepEqual(frames, [{ tag: FRAME_STATE_VECTOR, payload: localSv }]);

  const remoteSv = new Uint8Array([1, 7, 5]);
  channel.onmessage({ data: (await inboundFrame(key, FRAME_STATE_VECTOR, remoteSv)).buffer });
  await flush();
  assert.deepEqual(calls.deltaFor, [remoteSv]);
  frames = await decodeSent(key, channel);
  assert.deepEqual(frames.slice(1), [
    { tag: FRAME_DELTA, payload: new Uint8Array([9, 9]) },
    { tag: FRAME_STATE_VECTOR, payload: localSv },
  ]);

  const pc = FakePeerConnection.instances[0];
  pc.connectionState = 'failed';
  pc.onconnectionstatechange();
  assert.deepEqual(transport.getConnectedPeers(), []);

  t.mock.timers.tick(500);
  await flush();
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.equal(ws.sent.filter((m) => m.type === 'signal' && m.data.sdp?.type === 'offer').length, 2);

  const channel2 = FakePeerConnection.instances[1].channels.find((c) => c.label === 'crdt');
  channel2.open();
  await flush();
  assert.deepEqual(await decodeSent(key, channel2), [
    { tag: FRAME_STATE_VECTOR, payload: localSv },
  ]);
  assert.deepEqual(transport.getConnectedPeers(), ['peer-b']);
  transport.disconnect();
});

test('up-to-date peer receives no delta frame', async () => {
  const { transport, ws, key, calls } = await makeTransport('peer-a', {
    delta: new Uint8Array(0),
  });
  ws.receive({ type: 'room-peers', peers: ['peer-b'] });
  await flush();
  const channel = FakePeerConnection.instances[0].channels.find((c) => c.label === 'crdt');
  channel.open();
  await flush();
  channel.sent.length = 0;

  const remoteSv = new Uint8Array([1, 7, 3]);
  channel.onmessage({ data: (await inboundFrame(key, FRAME_STATE_VECTOR, remoteSv)).buffer });
  await flush();
  assert.deepEqual(calls.deltaFor, [remoteSv]);
  assert.deepEqual(await decodeSent(key, channel), []);
  transport.disconnect();
});

test('offline tears down the peer connection, ignores signals, and going online reconnects with state-vector sync', async () => {
  const { transport, ws, key, localSv } = await makeTransport('peer-z');
  ws.receive({ type: 'room-peers', peers: ['peer-a'] });
  await flush();
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(ws.sent.filter((m) => m.type === 'signal').length, 0);

  ws.receive({
    type: 'signal',
    from: 'peer-a',
    data: { sdp: { type: 'offer', sdp: 'fake-offer' } },
  });
  await flush();
  assert.equal(
    ws.sent.filter((m) => m.type === 'signal' && m.data.sdp?.type === 'answer').length,
    1,
  );

  const pc = FakePeerConnection.instances[0];
  const channel = new FakeDataChannel('crdt');
  pc.ondatachannel({ channel });
  channel.open();
  await flush();
  assert.deepEqual(await decodeSent(key, channel), [
    { tag: FRAME_STATE_VECTOR, payload: localSv },
  ]);

  transport.setOffline(true);
  assert.equal(pc.connectionState, 'closed');
  assert.deepEqual(transport.getConnectedPeers(), []);

  ws.receive({
    type: 'signal',
    from: 'peer-a',
    data: { sdp: { type: 'offer', sdp: 'fake-offer' } },
  });
  await flush();
  assert.equal(FakePeerConnection.instances.length, 1);

  transport.setOffline(false);
  await flush();
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.equal(ws.sent.filter((m) => m.type === 'signal' && m.data.sdp?.type === 'offer').length, 1);

  const channel2 = FakePeerConnection.instances[1].channels.find((c) => c.label === 'crdt');
  channel2.open();
  await flush();
  assert.deepEqual(await decodeSent(key, channel2), [
    { tag: FRAME_STATE_VECTOR, payload: localSv },
  ]);
  transport.disconnect();
});

test('buildIceServersFromEnv supports VITE_ICE_SERVERS JSON, legacy STUN/TURN vars, and safe fallbacks', () => {
  // Empty env falls back to default STUN server
  assert.deepEqual(buildIceServersFromEnv({}), DEFAULT_ICE_SERVERS);

  // Valid VITE_ICE_SERVERS JSON array (takes precedence over legacy vars)
  const configured = buildIceServersFromEnv({
    VITE_ICE_SERVERS: JSON.stringify([
      { urls: 'stun:stun.example.com:3478' },
      {
        urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
        username: 'alice',
        credential: 'turn-secret',
      },
    ]),
    VITE_STUN_URLS: 'stun:ignored.example.com:3478',
  });
  assert.deepEqual(configured, [
    { urls: 'stun:stun.example.com:3478' },
    {
      urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
      username: 'alice',
      credential: 'turn-secret',
    },
  ]);

  // Invalid schemes inside VITE_ICE_SERVERS are filtered out; malformed JSON falls back safely
  assert.deepEqual(
    parseIceServersJson(
      JSON.stringify([
        { urls: 'http://not-ice.example.com' },
        { urls: ['javascript:alert(1)', 'stuns:secure.example.com:5349'] },
      ]),
    ),
    [{ urls: ['stuns:secure.example.com:5349'] }],
  );
  assert.equal(parseIceServersJson('{not-valid-json'), null);

  assert.deepEqual(
    buildIceServersFromEnv({
      VITE_ICE_SERVERS: '{bad-json',
      VITE_STUN_URLS: 'stun:s1.example.com:3478, http://bad.example.com, stun:s2.example.com:3478',
      VITE_TURN_URL: 'turn:relay.example.com:3478',
      VITE_TURN_USER: 'zorv',
      VITE_TURN_PASS: 'pw',
    }),
    [
      { urls: ['stun:s1.example.com:3478', 'stun:s2.example.com:3478'] },
      { urls: 'turn:relay.example.com:3478', username: 'zorv', credential: 'pw' },
    ],
  );

  // Completely invalid VITE_ICE_SERVERS + invalid VITE_STUN_URLS still falls back to default STUN
  assert.deepEqual(
    buildIceServersFromEnv({
      VITE_ICE_SERVERS: JSON.stringify([{ urls: 'https://invalid.example.com' }]),
      VITE_STUN_URLS: 'https://also-invalid.example.com',
      VITE_TURN_URL: 'ftp://invalid.example.com',
    }),
    DEFAULT_ICE_SERVERS,
  );
});

