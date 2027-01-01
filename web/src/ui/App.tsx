import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getOrCreateRoomKeyStateFromHash, type RoomKeyStatus } from '../net/crypto';
import { P2PTransport, type TrafficEvent, type TransportMode } from '../net/transport';
import type { DocStats, WorkerRequest, WorkerResponse } from '../worker/crdt.worker';
import { appendDelta, clearRoom, listRooms, loadRoomState, PersistenceSession, saveSnapshot, formatStorageQuotaWarning, StorageQuotaMonitor } from '../worker/persistence';
import { EditorPane, type EditorPaneHandle, type LocalTextChange, type RemotePeerCursor } from './EditorPane';
import { InspectorPanel } from './InspectorPanel';
import { MarkdownPreview } from './MarkdownPreview';
import { getCurrentTheme, saveTheme, type Theme } from './theme';
import { getNextMenuItemIndex } from './exportMenu';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';

const PEER_COLORS = [
  '#58a6ff', '#3fb950', '#d29922', '#bc8cff', '#ff7b72', '#39d353',
  '#f778ba', '#56d4dd', '#ffa657', '#a5d6ff', '#d2a8ff', '#7ee787',
];

const INITIAL_STATS: DocStats = {
  activeChars: 0,
  tombstoneChars: 0,
  blockCount: 0,
  pendingOps: 0,
  rawBytes: 0,
  compressedBytes: 0,
};

function generateRoomId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `studio-${hex}`;
}

function getOrCreateRoomId(): string {
  const url = new URL(window.location.href);
  const existing = url.searchParams.get('room')?.trim();
  if (existing) {
    return existing;
  }
  const generated = generateRoomId();
  url.searchParams.set('room', generated);
  window.history.replaceState(null, '', url.toString());
  return generated;
}

function downloadDocument(roomId: string, text: string, extension: 'md' | 'txt'): void {
  const type = extension === 'md' ? 'text/markdown' : 'text/plain';
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  // The browser replaces characters that are not allowed in file names.
  link.download = `${roomId}.${extension}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url));
}

function generateIdentity(): { clientId: string; peerId: string } {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return {
    clientId: BigInt(`0x${hex}`).toString(),
    peerId: `peer-${hex.slice(0, 8)}`,
  };
}

function colorForPeer(peerId: string, occupied: ReadonlySet<string> = new Set()): string {
  let hash = 0;
  for (let i = 0; i < peerId.length; i += 1) {
    hash = (hash * 31 + peerId.charCodeAt(i)) >>> 0;
  }
  const start = hash % PEER_COLORS.length;
  for (let offset = 0; offset < PEER_COLORS.length; offset += 1) {
    const color = PEER_COLORS[(start + offset) % PEER_COLORS.length];
    if (!occupied.has(color)) return color;
  }
  return PEER_COLORS[start];
}

// Assign colors in peer-ID order, not arrival order. Every client with the same
// membership set therefore renders the same peer with the same color.
function colorAssignments(peerIds: string[]): Map<string, string> {
  const assigned = new Map<string, string>();
  const occupied = new Set<string>();
  for (const peerId of [...new Set(peerIds)].sort()) {
    const color = colorForPeer(peerId, occupied);
    assigned.set(peerId, color);
    occupied.add(color);
  }
  return assigned;
}

function readSignalingUrl(): string {
  const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
  const configured = meta.env?.VITE_SIGNALING_URL?.trim();
  if (configured) {
    return configured;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.hostname}:8080`;
}

function validateWsRelayUrl(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'wss:') {
      return parsed.toString();
    }
    if (parsed.protocol === 'ws:' && (window.location.protocol !== 'https:' || isLocalhost)) {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readInitialTransportConfig(): { mode: TransportMode; wsRelayUrl?: string } {
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get('mode')?.trim();
  const wsParam = validateWsRelayUrl(params.get('ws')?.trim());
  if (modeParam === 'ws-relay' || modeParam === 'webrtc' || modeParam === 'broadcast') {
    return { mode: modeParam, wsRelayUrl: wsParam };
  }
  const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
  const configuredSignaling = meta.env?.VITE_SIGNALING_URL?.trim();
  const isLocalhost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (configuredSignaling && !isLocalhost) {
    return { mode: 'webrtc', wsRelayUrl: wsParam };
  }
  return { mode: 'broadcast', wsRelayUrl: wsParam };
}

export function App() {
  const [roomId, setRoomId] = useState<string>(() => getOrCreateRoomId());
  const [rooms, setRooms] = useState<string[]>([]);
  const [showDocsDrawer, setShowDocsDrawer] = useState(false);

  const refreshRooms = useCallback(async () => {
    try {
      const stored = await listRooms();
      setRooms(stored.includes(roomId) ? stored : [roomId, ...stored]);
    } catch {
      setRooms((prev) => (prev.includes(roomId) ? prev : [roomId, ...prev]));
    }
  }, [roomId]);

  useEffect(() => {
    void refreshRooms();
  }, [refreshRooms]);

  const switchRoom = useCallback((nextRoomId: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set('room', nextRoomId);
    window.history.replaceState(null, '', url.toString());
    setRoomId(nextRoomId);
    setShowDocsDrawer(false);
  }, []);

  const createNewDocument = useCallback(() => {
    switchRoom(generateRoomId());
  }, [switchRoom]);

  const deleteDocument = useCallback(async (targetRoomId: string) => {
    if (!window.confirm('Delete the local copy of "' + targetRoomId + '"? This cannot be undone.')) {
      return;
    }
    try {
      await clearRoom(targetRoomId);
    } catch {
      // Ignore IndexedDB errors when clearing a room
    }
    const remaining = rooms.filter((r) => r !== targetRoomId);
    setRooms(remaining);
    if (targetRoomId === roomId) {
      switchRoom(remaining[0] ?? generateRoomId());
    }
  }, [roomId, rooms, switchRoom]);
  const initialTransport = useMemo(() => readInitialTransportConfig(), []);
  const identity = useMemo(() => generateIdentity(), []);

  const [ready, setReady] = useState(false);
  const [initialText, setInitialText] = useState('');
  const [previewText, setPreviewText] = useState('');
  const [showPreview, setShowPreview] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const shortcutsButtonRef = useRef<HTMLButtonElement | null>(null);
  const [theme, setTheme] = useState<Theme>(getCurrentTheme);

  const [transportMode, setTransportMode] = useState<TransportMode>(initialTransport.mode);
  const [connectionStatus, setConnectionStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [connectedPeers, setConnectedPeers] = useState<string[]>([]);
  const [offline, setOffline] = useState(false);
  const [latencyMs, setLatencyMs] = useState(0);
  const [reorderEnabled, setReorderEnabled] = useState(false);
  const [dropRate, setDropRate] = useState(0);

  const [stats, setStats] = useState<DocStats>(INITIAL_STATS);
  const [trafficLog, setTrafficLog] = useState<TrafficEvent[]>([]);
  const [remoteCursorsMap, setRemoteCursorsMap] = useState<Record<string, RemotePeerCursor>>({});
  const [cryptoKey, setCryptoKey] = useState<CryptoKey | null>(null);
  const [roomKeyStatus, setRoomKeyStatus] = useState<RoomKeyStatus>('active');
  const [storageWarning, setStorageWarning] = useState(''); const [persistenceWarning, setPersistenceWarning] = useState('');
  const persistenceRef = useRef<PersistenceSession | null>(null);
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const editorRef = useRef<EditorPaneHandle | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const transportRef = useRef<P2PTransport | null>(null);
  const cryptoKeyRef = useRef<CryptoKey | null>(null);
  const reqIdRef = useRef(0);
  const pendingRef = useRef(new Map<number, { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }>());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingLocalCountRef = useRef<number>(0);
  const sawRemoteWhilePendingRef = useRef<boolean>(false);
  const knownOpIdsRef = useRef<Set<number>>(new Set());
  const lastCursorSentRef = useRef<number>(0);
  const pendingCursorRef = useRef<{ anchor: number; head: number } | null>(null);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const callWorker = useCallback(<T extends WorkerResponse>(req: WorkerRequest): Promise<T> => {
    const worker = workerRef.current;
    if (!worker) {
      return Promise.reject(new Error('CRDT worker not initialized'));
    }
    const id = ++reqIdRef.current;
    return new Promise<T>((resolve, reject) => {
      pendingRef.current.set(id, {
        resolve: (res) => resolve(res as T),
        reject,
      });
      worker.postMessage({ ...req, id });
    });
  }, []);

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const refreshStatsAndText = useCallback(
    async (syncEditor: boolean) => {
      const [statsRes, textRes, undoRes] = await Promise.all([
        callWorker<Extract<WorkerResponse, { type: 'getStats' }>>({ type: 'getStats' }),
        callWorker<Extract<WorkerResponse, { type: 'getText' }>>({ type: 'getText' }),
        callWorker<Extract<WorkerResponse, { type: 'getUndoState' }>>({ type: 'getUndoState' }),
      ]);
      setStats(statsRes.stats);
      setPreviewText(textRes.text);
      setCanUndo(undoRes.canUndo);
      setCanRedo(undoRes.canRedo);
      if (syncEditor) {
        editorRef.current?.applyRemoteText(textRes.text);
      }
    },
    [callWorker],
  );

  const compact = useCallback(async () => {
    const svRes = await callWorker<Extract<WorkerResponse, { type: 'getStateVector' }>>({
      type: 'getStateVector',
    });
    const safeFrontier = transportRef.current?.getSafeFrontier(svRes.stateVector) ?? svRes.stateVector;
    const [snapRes, undoRes] = await Promise.all([
      callWorker<Extract<WorkerResponse, { type: 'compactSnapshotAt' }>>({
        type: 'compactSnapshotAt',
        stateVector: safeFrontier,
      }),
      callWorker<Extract<WorkerResponse, { type: 'serializeUndo' }>>({
        type: 'serializeUndo',
      }),
    ]);
    if (snapRes.snapshot.byteLength > 0) {
      const snapshotOpIds = new Set(knownOpIdsRef.current);
      const saved = await saveSnapshot(
        roomId,
        snapRes.snapshot,
        cryptoKeyRef.current,
        undoRes.data,
        snapshotOpIds,
      );
      if (saved) {
        for (const id of snapshotOpIds) {
          knownOpIdsRef.current.delete(id);
        }
      }
    }
  }, [callWorker, roomId]);

  const persistAndCompact = useCallback(
    async (delta: Uint8Array) => {
      if (delta.byteLength === 0) {
        return;
      }
      const session = persistenceRef.current;
      if (!session) return;
      await session.run(async () => {
        const { recordId, quota, shouldCompact } = await appendDelta(roomId, delta, cryptoKeyRef.current); if (quota?.shouldCompact) setStorageWarning(formatStorageQuotaWarning(quota));
        if (recordId >= 0) {
          knownOpIdsRef.current.add(recordId);
        }
        if (shouldCompact) {
          session.scheduleSnapshot(compact);
        }
      });
    },
    [compact, roomId],
  );

  useEffect(() => {
    const monitor = new StorageQuotaMonitor((quota) => { if (quota.shouldCompact) { setStorageWarning(formatStorageQuotaWarning(quota)); persistenceRef.current?.scheduleSnapshot(compact); } else if (quota.level === 'ok') { setStorageWarning(''); } }); monitor.start(); const worker = new Worker(new URL('../worker/crdt.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      if (typeof res.id !== 'number') {
        return;
      }
      const entry = pendingRef.current.get(res.id);
      if (!entry) {
        return;
      }
      pendingRef.current.delete(res.id);
      if (res.type === 'error') {
        entry.reject(new Error(res.error));
      } else {
        entry.resolve(res);
      }
    };

    worker.onerror = (err) => {
      for (const entry of pendingRef.current.values()) {
        entry.reject(new Error(err.message || 'Worker error'));
      }
      pendingRef.current.clear();
    };

    const session = new PersistenceSession(setPersistenceWarning, enqueue);
    persistenceRef.current = session;
    let cancelled = false;

    void enqueue(async () => {
      try {
        const { key: roomKey, status } = await getOrCreateRoomKeyStateFromHash();
        cryptoKeyRef.current = roomKey;
        if (!cancelled) {
          setCryptoKey(roomKey);
          setRoomKeyStatus(status);
        }
        await callWorker({ type: 'init', clientId: identity.clientId });
        await session.run(async () => {
          const persisted = await loadRoomState(roomId, roomKey);
          knownOpIdsRef.current = new Set(persisted.opIds);
          if (!cancelled && persisted.decryptFailures > 0) {
            setDecryptFailures((prev) => prev + persisted.decryptFailures);
          }
          if (persisted.snapshot && persisted.snapshot.byteLength > 0) {
            const isCompactSnap =
              persisted.snapshot.byteLength >= 3 &&
              persisted.snapshot[0] === 0x5a &&
              persisted.snapshot[1] === 0x53 &&
              persisted.snapshot[2] >= 0x01;
            if (isCompactSnap) {
              const result = await callWorker<Extract<WorkerResponse, { type: 'applyCompactSnapshot' }>>({
                type: 'applyCompactSnapshot', snapshot: persisted.snapshot,
              });
              if (!result.ok) throw new Error('Invalid local snapshot');
            } else {
              await callWorker({ type: 'applyDelta', delta: persisted.snapshot });
            }
          }
          for (const delta of persisted.deltas) {
            if (delta.byteLength > 0) {
              await callWorker({ type: 'applyDelta', delta });
            }
          }
          if (persisted.undoState && persisted.undoState.byteLength > 0) {
            const result = await callWorker<Extract<WorkerResponse, { type: 'deserializeUndo' }>>({
              type: 'deserializeUndo', data: persisted.undoState,
            });
            if (!result.ok) throw new Error('Invalid local undo state');
          }
          if (persisted.decryptFailures > 0) throw new Error('Unreadable local data');
        });
        const [textRes, statsRes, undoRes] = await Promise.all([
          callWorker<Extract<WorkerResponse, { type: 'getText' }>>({ type: 'getText' }),
          callWorker<Extract<WorkerResponse, { type: 'getStats' }>>({ type: 'getStats' }),
          callWorker<Extract<WorkerResponse, { type: 'getUndoState' }>>({ type: 'getUndoState' }),
        ]);
        if (!cancelled) {
          setInitialText(textRes.text);
          setPreviewText(textRes.text);
          setStats(statsRes.stats);
          setCanUndo(undoRes.canUndo);
          setCanRedo(undoRes.canRedo);
          setReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Failed to initialize CRDT session:', err);
          setReady(true);
        }
      }
    });

    return () => {
      cancelled = true; monitor.stop();
      session.close();
      persistenceRef.current = null;
      worker.terminate();
      workerRef.current = null;
      for (const entry of pendingRef.current.values()) {
        entry.reject(new Error('CRDT worker terminated'));
      }
      pendingRef.current.clear();
    };
  }, [callWorker, enqueue, identity.clientId, roomId]);

  useEffect(() => {
    if (!ready) {
      return;
    }

    const transport = new P2PTransport({
      roomId,
      peerId: identity.peerId,
      mode: transportMode,
      signalingUrl: transportMode === 'webrtc' ? readSignalingUrl() : undefined,
      wsRelayUrl: initialTransport.wsRelayUrl,
      cryptoKey,
      onDecryptError: () => {
        setDecryptFailures((prev) => prev + 1);
      },
      sync: {
        getStateVector: () =>
          enqueue(async () => {
            const res = await callWorker<Extract<WorkerResponse, { type: 'getStateVector' }>>({
              type: 'getStateVector',
            });
            return res.stateVector;
          }),
        getDeltaForStateVector: (remoteStateVector) =>
          enqueue(async () => {
            const res = await callWorker<Extract<WorkerResponse, { type: 'getDeltaForStateVector' }>>({
              type: 'getDeltaForStateVector',
              stateVector: remoteStateVector,
            });
            return res.delta;
          }),
        applyDelta: (delta) =>
          enqueue(async () => {
            const res = await callWorker<Extract<WorkerResponse, { type: 'applyDelta' }>>({
              type: 'applyDelta',
              delta,
            });
            if (res.integrated > 0) {
              await persistAndCompact(delta);
              if (pendingLocalCountRef.current > 0) {
                sawRemoteWhilePendingRef.current = true;
              }
            }
            await refreshStatsAndText(res.integrated > 0 && pendingLocalCountRef.current === 0);
            return res.integrated;
          }),
      },
      onPeersChange: (peers) => {
        setConnectedPeers(peers);

        // The relay is a transport endpoint, not an editor peer.
        // Always reconcile remote cursors against actual editor peers.
        const activePeerIds = new Set(
          peers.filter((peerId) => peerId !== 'ws-relay'),
        );

        setRemoteCursorsMap((prev) => {
          const survivingIds = Object.keys(prev).filter((id) =>
            activePeerIds.has(id),
          );

          const colors = colorAssignments(survivingIds);
          const next: Record<string, RemotePeerCursor> = {};

          for (const id of survivingIds) {
            next[id] = {
              ...prev[id],
              color: colors.get(id) ?? prev[id].color,
            };
          }

          return next;
        });
      },
      onStatusChange: (status) => {
        setConnectionStatus(status);
      },
      onPresence: (peerId, payload) => {
        if (!payload || typeof payload !== 'object') {
          return;
        }
        const presence = payload as { cursor?: unknown; anchor?: unknown; head?: unknown };
        const cursorVal = presence.cursor;
        if (typeof cursorVal !== 'number' || !Number.isFinite(cursorVal)) return;
        const anchor = typeof presence.anchor === 'number' && Number.isFinite(presence.anchor)
          ? presence.anchor : cursorVal;
        const head = typeof presence.head === 'number' && Number.isFinite(presence.head)
          ? presence.head : cursorVal;
        setRemoteCursorsMap((prev) => {
          const peerIds = [...Object.keys(prev).filter((id) => id !== peerId), peerId];
          const colors = colorAssignments(peerIds);
          const next: Record<string, RemotePeerCursor> = {};
          for (const [id, peer] of Object.entries(prev) as Array<[string, RemotePeerCursor]>) {
            next[id] = { ...peer, color: colors.get(id) ?? peer.color };
          }
          next[peerId] = {
            peerId,
            cursor: cursorVal,
            anchor,
            head,
            color: colors.get(peerId) ?? colorForPeer(peerId),
          };
          return next;
        });
      },
    });

    const unsubTraffic = transport.onTraffic((event) => {
      setTrafficLog((prev) => [event, ...prev].slice(0, 30));
    });

    transport.setOffline(offline);
    transport.setLatencyMs(latencyMs);
    transport.setReorderEnabled(reorderEnabled);
    transport.setDropRate(dropRate);

    transportRef.current = transport;
    transport.connect();

    return () => {
      unsubTraffic();
      transport.disconnect();
      transportRef.current = null;
      setConnectedPeers([]);
      setRemoteCursorsMap({});
    };
  }, [ready, roomId, identity.peerId, transportMode, cryptoKey, callWorker, enqueue, persistAndCompact, refreshStatsAndText]);

  const handleLocalChanges = useCallback(
    (changes: LocalTextChange[]) => {
      pendingLocalCountRef.current += 1;
      void enqueue(async () => {
        try {
          let deltaOffset = 0;
          for (const change of changes) {
            const pos = change.fromA + deltaOffset;
            const delLen = change.toA - change.fromA;
            if (delLen > 0) {
              const delRes = await callWorker<Extract<WorkerResponse, { type: 'localDelete' }>>({
                type: 'localDelete',
                index: pos,
                len: delLen,
              });
              if (delRes.delta.byteLength > 0) {
                transportRef.current?.broadcastDelta(delRes.delta);
                await persistAndCompact(delRes.delta);
              }
            }
            if (change.inserted.length > 0) {
              const insRes = await callWorker<Extract<WorkerResponse, { type: 'localInsert' }>>({
                type: 'localInsert',
                index: pos,
                text: change.inserted,
              });
              if (insRes.delta.byteLength > 0) {
                transportRef.current?.broadcastDelta(insRes.delta);
                await persistAndCompact(insRes.delta);
              }
            }
            deltaOffset += change.inserted.length - delLen;
          }
        } finally {
          pendingLocalCountRef.current = Math.max(0, pendingLocalCountRef.current - 1);
          const needsSync =
            pendingLocalCountRef.current === 0 && sawRemoteWhilePendingRef.current;
          if (pendingLocalCountRef.current === 0) {
            sawRemoteWhilePendingRef.current = false;
          }
          await refreshStatsAndText(needsSync);
        }
      });
    },
    [callWorker, enqueue, persistAndCompact, refreshStatsAndText],
  );

  const handleCursorChange = useCallback((anchor: number, head: number) => {
    // Keep the latest selection and use a trailing send. A pure leading throttle
    // can drop the final selection when the user stops moving within 40ms.
    pendingCursorRef.current = { anchor, head };
    const sendLatest = () => {
      cursorTimerRef.current = null;
      const latest = pendingCursorRef.current;
      if (!latest) return;
      pendingCursorRef.current = null;
      lastCursorSentRef.current = performance.now();
      transportRef.current?.broadcastPresence({
        cursor: latest.head,
        anchor: latest.anchor,
        head: latest.head,
      });
    };
    const elapsed = performance.now() - lastCursorSentRef.current;
    if (elapsed >= 40) {
      if (cursorTimerRef.current !== null) {
        clearTimeout(cursorTimerRef.current);
        cursorTimerRef.current = null;
      }
      sendLatest();
      return;
    }
    if (cursorTimerRef.current === null) {
      cursorTimerRef.current = setTimeout(sendLatest, Math.max(0, 40 - elapsed));
    }
  }, []);

  useEffect(() => () => {
    if (cursorTimerRef.current !== null) clearTimeout(cursorTimerRef.current);
  }, []);

  const handleCopyLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  }, []);

  const closeShortcuts = useCallback(() => {
    setShowShortcuts(false);
    shortcutsButtonRef.current?.focus();
  }, []);

  const openShortcuts = useCallback(() => {
    const menuEl = exportMenuRef.current;

    if (menuEl?.matches(':popover-open')) {
      menuEl.hidePopover();
    }

    setShowShortcuts(true);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const nextTheme: Theme = theme === 'dark' ? 'light' : 'dark';
  const handleToggleTheme = () => {
    saveTheme(nextTheme);
    setTheme(nextTheme);
  };

  const handleToggleOffline = useCallback(() => {
    setOffline((prev) => {
      const next = !prev;
      transportRef.current?.setOffline(next);
      return next;
    });
  }, []);

  const handleLatencyChange = useCallback((ms: number) => {
    setLatencyMs(ms);
    transportRef.current?.setLatencyMs(ms);
  }, []);

  const handleToggleReorder = useCallback(() => {
    setReorderEnabled((prev) => {
      const next = !prev;
      transportRef.current?.setReorderEnabled(next);
      return next;
    });
  }, []);

  const handleDropRateChange = useCallback((rate: number) => {
    setDropRate(rate);
    transportRef.current?.setDropRate(rate);
  }, []);

  const handleForceResync = useCallback(() => {
    void transportRef.current?.syncAllPeers();
  }, []);

  const handleUndo = useCallback(() => {
    void enqueue(async () => {
      const res = await callWorker<Extract<WorkerResponse, { type: 'undo' }>>({ type: 'undo' });
      if (res.delta.byteLength > 0) {
        transportRef.current?.broadcastDelta(res.delta);
        await persistAndCompact(res.delta);
        await refreshStatsAndText(true);
      }
    });
  }, [callWorker, enqueue, persistAndCompact, refreshStatsAndText]);

  const handleRedo = useCallback(() => {
    void enqueue(async () => {
      const res = await callWorker<Extract<WorkerResponse, { type: 'redo' }>>({ type: 'redo' });
      if (res.delta.byteLength > 0) {
        transportRef.current?.broadcastDelta(res.delta);
        await persistAndCompact(res.delta);
        await refreshStatsAndText(true);
      }
    });
  }, [callWorker, enqueue, persistAndCompact, refreshStatsAndText]);

  const remotePeers = useMemo(() => Object.values(remoteCursorsMap), [remoteCursorsMap]);

  useEffect(() => {
    const handleShortcutsKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== '?' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        showShortcuts
      ) {
        return;
      }

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.matches('input, textarea, select') ||
          target.closest('.cm-editor'))
      ) {
        return;
      }

      event.preventDefault();
      openShortcuts();
    };

    document.addEventListener('keydown', handleShortcutsKeyDown);
    return () => document.removeEventListener('keydown', handleShortcutsKeyDown);
  }, [showShortcuts, openShortcuts]);

  useEffect(() => {
    const menuEl = exportMenuRef.current;
    if (!menuEl) {
      return;
    }
    const handleToggle = (event: Event) => {
      const nextOpen = (event as Event & { newState?: string }).newState === 'open';
      setExportMenuOpen(nextOpen);
      if (nextOpen) {
        const firstItem = menuEl.querySelector<HTMLButtonElement>('[role="menuitem"]');
        firstItem?.focus();
      } else if (menuEl.contains(document.activeElement) && !showShortcuts) {
        exportButtonRef.current?.focus();
      }
    };
    menuEl.addEventListener('toggle', handleToggle);
    return () => {
      menuEl.removeEventListener('toggle', handleToggle);
    };
  }, [showShortcuts]);

  const handleExportButtonKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') {
      return;
    }
    const menuEl = exportMenuRef.current;
    if (!menuEl) {
      return;
    }
    e.preventDefault();
    if (!exportMenuOpen && typeof menuEl.showPopover === 'function') {
      menuEl.showPopover();
    }
    const items = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    if (items.length > 0) {
      const idx = e.key === 'ArrowUp' ? items.length - 1 : 0;
      items[idx].focus();
    }
  };

  const handleExportMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menuEl = exportMenuRef.current;
    if (!menuEl) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (typeof menuEl.hidePopover === 'function') {
        menuEl.hidePopover();
      }
      exportButtonRef.current?.focus();
      return;
    }
    if (e.key === 'Tab') {
      if (typeof menuEl.hidePopover === 'function') {
        menuEl.hidePopover();
      }
      return;
    }
    const items = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = getNextMenuItemIndex(currentIndex, items.length, e.key);
    if (nextIndex !== null) {
      e.preventDefault();
      items[nextIndex].focus();
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-dot" />
            <span>CRDT Studio</span>
          </div>
          <div className="room-chip">
            <span>room</span>
            <strong>{roomId}</strong>
          </div>
          <button
            type="button"
            className="btn"
            aria-label="Documents"
            title="Switch or manage local documents"
            onClick={() => {
              void refreshRooms();
              setShowDocsDrawer((prev) => !prev);
            }}
          >
            Docs ({rooms.length})
          </button>
          {showDocsDrawer && (
            <div className="docs-drawer" role="region" aria-label="Local documents">
              <div className="docs-drawer-header">
                <strong>Local Documents</strong>
                <button type="button" className="btn" aria-label="New document" onClick={createNewDocument}>
                  + New
                </button>
              </div>
              <ul className="docs-drawer-list">
                {rooms.map((id) => (
                  <li key={id} className="docs-drawer-item">
                    <button
                      type="button"
                      className={id === roomId ? 'btn btn-active' : 'btn'}
                      onClick={() => switchRoom(id)}
                    >
                      {id}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      aria-label={`Delete ${id}`}
                      onClick={() => void deleteDocument(id)}
                    >
                      &times;
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <button type="button" className="btn" aria-label="Copy room link" title="Copy room link" onClick={() => void handleCopyLink()}>
            {copied ? 'Copied!' : 'Copy Room Link'}
          </button>
          <div>
            <button
              ref={exportButtonRef}
              type="button"
              className="btn"
              disabled={!ready}
              aria-label="Export"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              aria-controls="export-menu"
              title="Download the document"
              popoverTarget="export-menu"
              onKeyDown={handleExportButtonKeyDown}
            >
              Export &#9662;
            </button>
            <div
              id="export-menu"
              ref={exportMenuRef}
              className="export-menu"
              popover="auto"
              role="menu"
              aria-label="Export options"
              onKeyDown={handleExportMenuKeyDown}
            >
              <button
                type="button"
                role="menuitem"
                className="btn btn-full"
                popoverTarget="export-menu"
                onClick={() => downloadDocument(roomId, previewText, 'md')}
              >
                Markdown (.md)
              </button>
              <button
                type="button"
                role="menuitem"
                className="btn btn-full"
                popoverTarget="export-menu"
                onClick={() => downloadDocument(roomId, previewText, 'txt')}
              >
                Plain text (.txt)
              </button>
            </div>
          </div>
        </div>

        <div className="topbar-right">
          <button
            ref={shortcutsButtonRef}
            type="button"
            className="btn"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={openShortcuts}
          >
            Shortcuts
          </button>
          <button
            type="button"
            className="btn"
            disabled={!ready || !canUndo}
            onClick={handleUndo}
            aria-label="Undo"
            title="Undo (Ctrl+Z / Cmd+Z)"
          >
            Undo
          </button>
          <button
            type="button"
            className="btn"
            disabled={!ready || !canRedo}
            onClick={handleRedo}
            aria-label="Redo"
            title="Redo (Ctrl+Shift+Z / Ctrl+Y)"
          >
            Redo
          </button>
          <button
            type="button"
            className={`btn ${showPreview ? 'btn-active' : ''}`}
            aria-label="Preview"
            aria-pressed={showPreview}
            title="Toggle markdown preview"
            onClick={() => setShowPreview((v) => !v)}
          >
            Preview
          </button>
          <button
            type="button"
            className={`btn ${showInspector ? 'btn-active' : ''}`}
            aria-label="Inspector"
            aria-pressed={showInspector}
            title="Toggle CRDT inspector"
            onClick={() => setShowInspector((v) => !v)}
          >
            Inspector
          </button>
          <button
            type="button"
            className="btn"
            aria-label={`Switch to ${nextTheme} theme`}
            title={`Switch to ${nextTheme} theme`}
            onClick={handleToggleTheme}
          >
            {nextTheme === 'light' ? 'Light' : 'Dark'}
          </button>
        </div>
      </header>

      {showShortcuts && <KeyboardShortcutsModal onClose={closeShortcuts} />}

      {(persistenceWarning || storageWarning) && <div role="alert">{persistenceWarning || storageWarning}</div>}

      {copied && (
        <div className="room-link-toast" role="status" aria-live="polite">
          Room link copied to clipboard!
        </div>
      )}

      <main className="workspace">
        <div className="editor-area">
          {ready ? (
            <EditorPane
              ref={editorRef}
              theme={theme}
              initialText={initialText}
              remotePeers={remotePeers}
              onLocalChanges={handleLocalChanges}
              onCursorChange={handleCursorChange}
              onUndo={handleUndo}
              onRedo={handleRedo}
            />
          ) : (
            <div className="loading-banner">Initializing WASM CRDT engine &amp; IndexedDB...</div>
          )}

          {showPreview && <MarkdownPreview text={previewText} />}
        </div>

        <InspectorPanel
          open={showInspector}
          transportMode={transportMode}
          onModeChange={setTransportMode}
          connectionStatus={connectionStatus}
          connectedPeers={connectedPeers}
          offline={offline}
          onToggleOffline={handleToggleOffline}
          latencyMs={latencyMs}
          onLatencyChange={handleLatencyChange}
          reorderEnabled={reorderEnabled}
          onToggleReorder={handleToggleReorder}
          dropRate={dropRate}
          onDropRateChange={handleDropRateChange}
          onForceResync={handleForceResync}
          stats={stats}
          trafficLog={trafficLog}
          roomKeyStatus={roomKeyStatus}
          decryptFailures={decryptFailures}
          hasWsRelay={Boolean(initialTransport.wsRelayUrl)}
        />
      </main>
    </div>
  );
}
