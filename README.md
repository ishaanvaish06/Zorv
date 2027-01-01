# Zorv (CRDT - STUDIO)

Local-first peer-to-peer collaborative code and Markdown studio built on a custom C++20 YATA/Fugue-inspired CRDT engine compiled to WebAssembly.

## Architecture Overview

```mermaid
flowchart TB
    subgraph Browser["Browser Client (Local-First)"]
        subgraph MainThread["Main Thread (web/src/ui)"]
            UI["React UI: App, EditorPane (CodeMirror 6 + @zorv/codemirror), MarkdownPreview, InspectorPanel"]
            IDB[("IndexedDB (web/src/worker/persistence.ts) - AES-256-GCM encrypted ops & snapshots")]
            Transport["P2P Transport (transport.ts)"]
        end

        subgraph Worker["Dedicated Web Worker (web/src/worker/crdt.worker.ts)"]
            Core["@zorv/core (ZorvDoc)"]
            WASM["crdt_engine.wasm (C++20 YataDoc, UndoManager, Binary Codec)"]
            Core --> WASM
        end

        UI <-->|"postMessage (binary deltas & state vectors)"| Worker
        UI <-->|"Load / append / compact encrypted records"| IDB
        UI <-->|"Local deltas, remote sync & cursor presence"| Transport
    end

    subgraph SignalingInfra["Signaling & NAT Traversal (No Document Sync)"]
        Signaling["Signaling Server (signaling/src/server.ts) - Stateless WebSocket JSON relay"]
        ICE["STUN / TURN Servers (ICE Discovery / Relay)"]
    end

    subgraph SyncTargets["Document & Presence Sync Peers"]
        Peers["Remote Browser Peers"]
        Tabs["Same-Origin Browser Tabs"]
        Relay["Binary WS Relay / @zorv/cli (ws-relay mode)"]
    end

    Transport <-->|"JSON over WebSocket (join-room, SDP, ICE)"| Signaling
    Transport <-.->|"ICE candidate discovery / TURN relay"| ICE
    Transport <-->|"WebRTC DataChannels: crdt (ordered) & presence (unreliable)"| Peers
    Transport <-->|"BroadcastChannel (crdt-studio:roomId)"| Tabs
    Transport <-->|"Encrypted binary WebSocket frames"| Relay
```

### Component Interactions
- **Main Thread UI (`web/src/ui/`)**: `App.tsx` derives or imports the room `CryptoKey` from the URL `#key` fragment via `web/src/net/crypto.ts`, coordinates serialized worker RPC calls, and manages persistence and `P2PTransport` alongside CodeMirror 6 (`@zorv/codemirror`), live Markdown preview, and the Inspector.
- **Dedicated Web Worker (`web/src/worker/crdt.worker.ts`)**: Runs `@zorv/core` (`ZorvDoc`) backed by the Emscripten-compiled C++20 `crdt_engine.wasm` module off the main thread, exchanging binary deltas, state vectors, undo/redo state, and compact snapshots via `postMessage`.
- **IndexedDB Persistence (`web/src/worker/persistence.ts`)**: Directly calls `encryptFramePayload` / `decryptFramePayload` from `web/src/net/crypto.ts` (AES-256-GCM) to store binary operation logs (`ops`) and compact them into snapshots and undo state (`snapshots`) for offline-first reload.
- **P2P Transport (`web/src/net/transport.ts`)**: Directly encrypts/decrypts tagged frames (`state-vector`, `delta`, `presence`) with `web/src/net/crypto.ts` and synchronizes peers over WebRTC DataChannels (`crdt` ordered/reliable; `presence` unordered with `maxRetransmits: 0`), same-origin `BroadcastChannel`, or binary WebSocket frames (`ws-relay` mode).
- **Signaling Server (`signaling/src/server.ts`)**: Stateless WebSocket server that relays JSON `join-room` and WebRTC `signal` (SDP/ICE) messages between peers; document edits and sync frames are sent over WebRTC, `BroadcastChannel`, or `ws-relay` rather than this JSON signaling protocol.

### Core Engineering Principles
- **Local-first P2P**: Collaborative editing with peer-to-peer synchronization and IndexedDB local persistence.
- **Zero External CRDT Libraries**: Custom CRDT implementation with **no** `Yjs`, `Automerge`, or `Loro` in production code (`engine/`, `signaling/`, `web/`). `Yjs` is permitted **only** inside `benchmarks/` for comparative benchmarking.
- **Pure C++20 Engine**: Core CRDT engine in `engine/` with zero web or browser dependencies, compiled to WebAssembly via Emscripten (`-std=c++20 -O3 -flto -Wall -Wextra -Werror`) with ES6 module output.
- **Compact Binary Wire Format**: Custom varint/little-endian binary encoding for operations and State Vectors (no JSON over the wire for edits or synchronization payloads).

## Repository Layout

- `engine/` — Pure C++20 core CRDT engine, CMake build configuration, Emscripten build script, and property-based fuzz test suite.
- `signaling/` — Stateless WebSocket SDP/ICE relay server (`Dockerfile` included).
- `web/` — Vite + React + TypeScript frontend, CodeMirror 6 integration, Web Worker, IndexedDB persistence, and Vercel/Cloudflare deployment configs.
- `benchmarks/` — Comparative benchmark suite (`Yjs` allowed here only) and raw CSV output.

## Build & Test Commands

### Workspace tests

From the repository root, build the packages before running their tests against the compiled output:

```bash
npm ci
npm run build
npm test
```

This runs the core, CodeMirror, CLI, MCP, adapters and web test suites. Run the native engine, signaling server and Playwright tests separately.

### 1. C++20 Engine & Property-Based Fuzz Tests (GCC/Clang)
```bash
cmake -S engine -B engine/build
cmake --build engine/build
ctest --test-dir engine/build --output-on-failure
```

### 2. Emscripten WebAssembly Build
Requires Emscripten (`em++`):
```bash
./engine/build_wasm.sh
```
Outputs `web/src/worker/wasm/crdt_engine.js` and `web/src/worker/wasm/crdt_engine.wasm`.

### 3. Signaling Server
```bash
cd signaling
npm install
npm run build
npm start
```
Or via Docker:
```bash
docker build -t zorv-signaling ./signaling
docker run -p 8080:8080 zorv-signaling
```

### 4. Web Frontend (Dev & Production Build)
```bash
cd web
npm install
npm run typecheck
npm run dev      # local dev server
npm run build    # outputs web/dist/
```

### 5. Benchmarks
```bash
cd benchmarks
npm install
cd ..
node benchmarks/run_bench.mjs
```
Outputs a Markdown summary table to stdout and raw metrics to `benchmarks/results.csv`.

## Free-Tier Deployment Guide

### Frontend (`web/`) — Vercel or Cloudflare Pages
Both platforms provide free static hosting with automatic HTTPS and global CDN:
- **Vercel**:
  - Keep **Root Directory** at the repository root (`.`).
  - Root `vercel.json` configures `npm ci`, builds `@zorv/core`, `@zorv/codemirror`, and `crdt-studio-web`, serves `web/dist`, and sets SPA fallback rewrites (`/(.*) -> /index.html`), `COOP` headers, and immutable asset caching.
- **Cloudflare Pages**:
  - Set **Root Directory** to `web`.
  - Build Command: `npm run build` | Build Output Directory: `dist`.
  - `web/public/_headers` configures `COOP`/`COEP` headers and immutable asset caching alongside Cloudflare's built-in SPA fallback.

### Signaling Server (`signaling/`) — Render or Fly.io
`signaling/Dockerfile` packages the stateless WebSocket SDP/ICE relay on Node 22 Alpine (port `8080`):
- **Render**: Create a new **Web Service** from the repository, set **Root Directory** to `signaling`, Runtime to **Docker**, and select the Free instance tier.
- **Fly.io**: Run `fly launch` inside `signaling/` using `signaling/Dockerfile` (exposed port `8080`).

Set the resulting `wss://...` signaling URL in `VITE_SIGNALING_URL` (see [web/.env.example](./web/.env.example)) when deploying across devices.

### NAT Traversal & TURN Relay
By default, WebRTC uses `stun:stun.l.google.com:19302` for ICE discovery. Peers behind symmetric NATs or strict corporate firewalls require a TURN relay—configure `VITE_TURN_URL`, `VITE_TURN_USER`, and `VITE_TURN_PASS` in your deployment environment (no hardcoded public TURN credentials are baked into the client bundle).

## Benchmark Results

Measured with `node --expose-gc benchmarks/run_bench.mjs` (Node.js v26.14.0, comparing `web/src/worker/wasm/crdt_engine.wasm` with `-sINITIAL_MEMORY=2MB` against `yjs`):

- **Exact apples-to-apples metrics**: `Binary Delta Wire Size (bytes)` and `p99 Local Insert Latency (ms)`.
- **Memory metrics**: `Structural Est. (B/char)` is an engine-reported estimate (Zorv uses `128 B/block + rawBytes`; Yjs uses `Y.encodeStateAsUpdate` bytes/char). `Allocated Mem Growth (B/char)` measures actual WASM linear memory page growth (with the active WASM base reservation noted) vs. Node `heapUsed` delta after `global.gc()`.

| Trace | Engine | Ops/sec | Structural Est. (B/char) | Allocated Mem Growth (B/char) | Binary Delta Wire Size (bytes) | p99 Local Insert Latency (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Trace A: 50k Sequential Inserts | Zorv C++20 WASM | 1,451,837 | 1.00 | 27.53 (+2 MiB base) | 50,008 | 0.0032 |
| Trace A: 50k Sequential Inserts | Yjs (JS) | 413,179 | 1.00 | 70.67 | 50,018 | 0.0075 |
| Trace B: 50k Random Inserts/Deletes | Zorv C++20 WASM | 614,012 | 226.90 | 323.42 (+4 MiB base) | 481,462 | 0.0068 |
| Trace B: 50k Random Inserts/Deletes | Yjs (JS) | 162,657 | 31.05 | 921.44 | 616,635 | 0.0207 |
| Trace C: 2-Peer Anti-Entropy Merge (10k ops) | Zorv C++20 WASM | 746,128 | 177.85 | 0.00 (+24 MiB base) | 94,764 | 0.0049 |
| Trace C: 2-Peer Anti-Entropy Merge (10k ops) | Yjs (JS) | 446,694 | 21.00 | 1356.53 | 129,063 | 0.0124 |

Raw CSV data is stored in [benchmarks/results.csv](./benchmarks/results.csv).

### Optional signaling room authentication

The signaling server supports optional JWT-based room authentication.
Authentication is disabled by default for local development.

| Environment variable | Description | Default |
| --- | --- | --- |
| `AUTH_ENABLED` | Enable room authentication | `false` |
| `AUTH_SECRET` | Shared HS256 signing secret | Unset |

To enable authentication:

```bash
# Generate a secret once:
openssl rand -hex 32

# Store it securely and share it with the token-issuing backend.
# Load the same stored secret into AUTH_SECRET on every restart.
AUTH_ENABLED=true AUTH_SECRET="${AUTH_SECRET:?Set the stored signing secret}" npm start
```

When authentication is enabled, clients must include a signed JWT
in their `join-room` message:

```json
{
  "type": "join-room",
  "roomId": "room-1",
  "peerId": "peer-a",
  "token": "<signed-jwt>"
}
```

Tokens must use HS256 and contain a matching `roomId` claim
and a valid expiration (`exp`) claim.

Missing, invalid, expired, or mismatched tokens are rejected
with WebSocket close code `1008`.

The server refuses to start if authentication is enabled
without a signing secret.

Generate tokens in a trusted backend. Never expose the signing
secret to browser clients or commit it to version control.
Use secure WebSocket connections (WSS) in production.

Authentication is enforced when joining or switching rooms.
Token issuance, frontend integration, and continuous session
expiration enforcement are outside the scope of this feature.
