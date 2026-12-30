import test from 'node:test';
import assert from 'node:assert/strict';
import { MarkSet, ZorvDoc, ZorvList, ZorvMap } from '../dist/index.js';

test('ZorvDoc insert, delete, delta sync, undo/redo, undo serialize, and compactSnapshotAt', async () => {
  const p1 = await ZorvDoc.create(1n);
  const p2 = await ZorvDoc.create(2n);

  const d1 = p1.insert(0, 'hello world');
  assert.equal(p1.getText(), 'hello world');
  assert.equal(p2.applyDelta(d1) > 0, true);
  assert.equal(p2.getText(), 'hello world');

  const d2 = p1.delete(5, 6);
  assert.equal(p1.getText(), 'hello');
  p2.applyDelta(d2);
  assert.equal(p2.getText(), 'hello');

  const stats = p1.getStats();
  assert.equal(stats.activeChars, 5);
  assert.equal(stats.tombstoneChars, 6);

  const undoBlob = p1.serializeUndo();
  const p1Reload = await ZorvDoc.create(1n);
  p1Reload.applyDelta(p1.encodeDelta());
  assert.equal(p1Reload.deserializeUndo(undoBlob), true);

  const u = p1Reload.undo();
  p2.applyDelta(u);
  assert.equal(p1Reload.getText(), 'hello world');
  assert.equal(p2.getText(), 'hello world');

  const r = p1Reload.redo();
  p2.applyDelta(r);
  assert.equal(p1Reload.getText(), 'hello');
  assert.equal(p2.getText(), 'hello');

  const snap = p1Reload.compactSnapshotAt(p1Reload.getStateVector());
  const p3 = await ZorvDoc.create(3n);
  assert.equal(p3.applyCompactSnapshot(snap), true);
  assert.equal(p3.getText(), 'hello');
  assert.equal(p3.getStats().tombstoneChars, 0);

  p1.destroy();
  p1Reload.destroy();
  p2.destroy();
  p3.destroy();
});

test('ZorvMap, ZorvList, and MarkSet WASM wrappers', async () => {
  const m1 = await ZorvMap.create(1n);
  const m2 = await ZorvMap.create(2n);
  m1.set('k', 'v1');
  m2.set('k', 'v2');
  assert.equal(m1.applyDelta(m2.encodeDelta()), true);
  assert.equal(m1.get('k'), 'v2');

  const l1 = await ZorvList.create(1n);
  const l2 = await ZorvList.create(2n);
  l1.insert(0, 'a');
  l1.insert(1, 'b');
  assert.equal(l2.applyDelta(l1.encodeDelta()), true);
  assert.equal(l2.size(), 2);
  assert.equal(l2.get(1), 'b');

  const doc = await ZorvDoc.create(1n);
  doc.insert(0, 'abcdef');
  const ms1 = await MarkSet.create(1n);
  ms1.addMark({ clientId: 1n, clock: 1 }, { clientId: 1n, clock: 4 }, 'bold', 'true');
  const marks = ms1.getMarksAt(doc, 2);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].attr, 'bold');

  const ms2 = await MarkSet.create(2n);
  assert.equal(ms2.decode(ms1.encode()), true);
  assert.equal(ms2.getMarksAt(doc, 2).length, 1);

  ms1.destroy();
  ms2.destroy();
  doc.destroy();
  l1.destroy();
  l2.destroy();
  m1.destroy();
  m2.destroy();
});

test('ZorvDoc clamps edits at empty and out-of-range boundaries', async () => {
  const doc = await ZorvDoc.create(1n);
  try {
    assert.equal(doc.delete(0, 1).byteLength, 0);
    assert.equal(doc.getText(), '');
    doc.insert(10, 'é');
    doc.insert(-1, 'a');
    doc.insert(99, 'b');
    assert.equal(doc.getText(), 'aéb');
    assert.equal(doc.delete(99, 1).byteLength, 0);
    doc.delete(1, 99);
    assert.equal(doc.getText(), 'a');
    doc.delete(-1, 2);
    assert.equal(doc.getText(), '');
  } finally {
    doc.destroy();
  }
});

test('concurrent edits on opposite sides of a surrogate pair converge', async () => {
  const a = await ZorvDoc.create(1n);
  const b = await ZorvDoc.create(2n);
  try {
    b.applyDelta(a.insert(0, 'é😀界'));
    const before = a.insert(1, '🌙');
    const after = b.insert(3, '!');
    a.applyDelta(after);
    b.applyDelta(before);
    assert.equal(a.getText(), 'é🌙😀!界');
    assert.equal(b.getText(), a.getText());

    a.applyDelta(b.delete(3, 2));
    assert.equal(a.getText(), 'é🌙!界');
    assert.equal(b.getText(), a.getText());
  } finally {
    a.destroy();
    b.destroy();
  }
});

test('ZorvDoc maps UTF-16 indices accurately for non-ASCII and emoji text', async () => {
  const d1 = await ZorvDoc.create(1n);
  const d2 = await ZorvDoc.create(2n);

  d2.applyDelta(d1.insert(0, 'café😀!'));
  assert.equal(d1.getText(), 'café😀!');

  d2.applyDelta(d1.insert(6, 'X'));
  assert.equal(d1.getText(), 'café😀X!');
  assert.equal(d2.getText(), 'café😀X!');

  d2.applyDelta(d1.delete(4, 2));
  assert.equal(d1.getText(), 'caféX!');
  assert.equal(d2.getText(), 'caféX!');

  d2.applyDelta(d1.delete(3, 1));
  assert.equal(d1.getText(), 'cafX!');
  assert.equal(d2.getText(), 'cafX!');

  d2.applyDelta(d1.insert(1, '中'));
  assert.equal(d1.getText(), 'c中afX!');
  d2.applyDelta(d1.insert(2, '—'));
  assert.equal(d1.getText(), 'c中—afX!');
  assert.equal(d2.getText(), 'c中—afX!');

  d1.destroy();
  d2.destroy();
});

test('ZorvMap concurrent key overwrites, deletions, re-insertions, and nested payloads converge', async () => {
  const m1 = await ZorvMap.create(1n);
  const m2 = await ZorvMap.create(2n);

  // Concurrent updates on distinct and overlapping keys
  m1.set('shared', 'from-1');
  m1.set('only-1', JSON.stringify({ nested: { count: 1, tags: ['a'] } }));
  m2.set('shared', 'from-2');
  m2.set('only-2', 'café🚀');

  // Bidirectional delta exchange must converge identically
  const d1 = m1.encodeDelta();
  const d2 = m2.encodeDelta();
  assert.equal(m1.applyDelta(d2), true);
  assert.equal(m2.applyDelta(d1), true);

  assert.equal(m1.get('shared'), m2.get('shared'));
  assert.equal(m1.get('only-1'), m2.get('only-1'));
  assert.equal(m1.get('only-2'), 'café🚀');
  assert.equal(m2.get('only-2'), 'café🚀');

  // Nested payload update + delete/re-set lifecycle
  m1.set('only-1', JSON.stringify({ nested: { count: 2, tags: ['a', 'b'] } }));
  m2.delete('only-2');
  assert.equal(m2.has('only-2'), false);
  assert.equal(m2.get('only-2'), null);

  m1.applyDelta(m2.encodeDelta());
  m2.applyDelta(m1.encodeDelta());
  assert.equal(m1.has('only-2'), false);
  assert.deepEqual(JSON.parse(m2.get('only-1')), { nested: { count: 2, tags: ['a', 'b'] } });

  // Re-setting a previously deleted key
  m2.set('only-2', 'restored');
  m1.applyDelta(m2.encodeDelta());
  assert.equal(m1.has('only-2'), true);
  assert.equal(m1.get('only-2'), 'restored');

  m1.destroy();
  m2.destroy();
});

test('ZorvList boundary insertions, deletions, out-of-bounds guards, and concurrent sync', async () => {
  const l1 = await ZorvList.create(1n);
  const l2 = await ZorvList.create(2n);

  // Empty list boundary checks
  assert.equal(l1.size(), 0);
  assert.equal(l1.get(0), null);
  assert.equal(l1.delete(0), false);

  // Insert at start, end, and middle
  l1.insert(0, 'head');
  l1.insert(1, 'tail');
  l1.insert(1, 'mid');
  assert.equal(l1.size(), 3);
  assert.equal(l1.get(0), 'head');
  assert.equal(l1.get(1), 'mid');
  assert.equal(l1.get(2), 'tail');
  assert.equal(l1.get(3), null);

  // Sync baseline to l2, then perform concurrent boundary edits
  assert.equal(l2.applyDelta(l1.encodeDelta()), true);
  assert.equal(l2.size(), 3);

  l1.insert(0, 'peer1-start');
  l2.insert(l2.size(), 'peer2-end');
  l1.delete(2); // delete 'mid' on l1 (index 2 after peer1-start inserted at 0)

  const delta1 = l1.encodeDelta();
  const delta2 = l2.encodeDelta();
  assert.equal(l1.applyDelta(delta2), true);
  assert.equal(l2.applyDelta(delta1), true);

  assert.equal(l1.size(), l2.size());
  const items1 = Array.from({ length: l1.size() }, (_, i) => l1.get(i));
  const items2 = Array.from({ length: l2.size() }, (_, i) => l2.get(i));
  assert.deepEqual(items1, items2);
  assert.equal(items1.includes('peer1-start'), true);
  assert.equal(items1.includes('peer2-end'), true);
  assert.equal(items1.includes('mid'), false);

  // Delete remaining boundary items down to empty
  while (l1.size() > 0) {
    assert.equal(l1.delete(l1.size() - 1), true);
  }
  assert.equal(l1.size(), 0);
  assert.equal(l1.delete(0), false);

  l1.destroy();
  l2.destroy();
});

test('ZorvDoc binary state vector delta sync converges across peers', async () => {
  const p1 = await ZorvDoc.create(1n);
  const p2 = await ZorvDoc.create(2n);
  const p3 = await ZorvDoc.create(3n);

  p2.applyDelta(p1.insert(0, 'alpha '));
  p3.applyDelta(p1.encodeDelta(p3.getStateVector()));
  assert.equal(p3.getText(), 'alpha ');

  // Offline divergent edits while p3 stays behind
  p1.insert(p1.getText().length, 'beta');
  p2.insert(0, 'start: ');

  // Incremental delta sync via remote state vectors
  const sv2 = p2.getStateVector();
  const sv1 = p1.getStateVector();
  p2.applyDelta(p1.encodeDelta(sv2));
  p1.applyDelta(p2.encodeDelta(sv1));
  assert.equal(p1.getText(), p2.getText());

  // Catch up p3 from p1 using p3's binary state vector
  const deltaForP3 = p1.encodeDelta(p3.getStateVector());
  assert.equal(deltaForP3.byteLength > 0, true);
  p3.applyDelta(deltaForP3);
  assert.equal(p3.getText(), p1.getText());

  // No-op delta applies 0 operations when already synchronized
  assert.equal(p3.applyDelta(p1.encodeDelta(p3.getStateVector())), 0);

  p1.destroy();
  p2.destroy();
  p3.destroy();
});

test('ZorvDoc randomized multi-peer concurrent edits, out-of-order delivery, and duplicate deltas converge', async () => {
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (const seed of [101, 2027, 4242]) {
    const rng = mulberry32(seed);
    const peers = await Promise.all([
      ZorvDoc.create(1n),
      ZorvDoc.create(2n),
      ZorvDoc.create(3n),
      ZorvDoc.create(4n),
    ]);
    const alphabet = ['a', 'b', 'c', 'é', ' ', '\n', '😀'];
    const pendingByTarget = [[], [], [], []];

    try {
      for (let step = 0; step < 80; step += 1) {
        const idx = Math.floor(rng() * peers.length);
        const doc = peers[idx];
        const current = doc.getText();
        let delta;
        if (current.length === 0 || rng() < 0.68) {
          const pos = Math.floor(rng() * (current.length + 1));
          // Avoid splitting a UTF-16 surrogate pair
          const safePos =
            pos > 0 &&
            pos < current.length &&
            current.charCodeAt(pos - 1) >= 0xd800 &&
            current.charCodeAt(pos - 1) <= 0xdbff
              ? pos - 1
              : pos;
          const ch = alphabet[Math.floor(rng() * alphabet.length)];
          delta = doc.insert(safePos, ch);
        } else {
          const pos = Math.floor(rng() * current.length);
          const safePos =
            pos > 0 &&
            current.charCodeAt(pos - 1) >= 0xd800 &&
            current.charCodeAt(pos - 1) <= 0xdbff
              ? pos - 1
              : pos;
          const isHigh =
            current.charCodeAt(safePos) >= 0xd800 && current.charCodeAt(safePos) <= 0xdbff;
          const len = isHigh ? 2 : 1;
          delta = doc.delete(safePos, Math.min(len, current.length - safePos));
        }

        for (let target = 0; target < peers.length; target += 1) {
          if (target !== idx) {
            pendingByTarget[target].push(delta);
          }
        }

        // Periodically deliver a random subset out-of-order, sometimes duplicated
        if (rng() < 0.45) {
          const receiver = Math.floor(rng() * peers.length);
          const queue = pendingByTarget[receiver];
          if (queue.length > 0) {
            const pick = Math.floor(rng() * queue.length);
            const [d] = queue.splice(pick, 1);
            peers[receiver].applyDelta(d);
            if (rng() < 0.35) {
              assert.equal(peers[receiver].applyDelta(d), 0);
            }
          }
        }
      }

      // Flush remaining deltas in reverse/shuffled order and verify idempotency
      for (let target = 0; target < peers.length; target += 1) {
        const queue = pendingByTarget[target];
        for (let i = queue.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rng() * (i + 1));
          [queue[i], queue[j]] = [queue[j], queue[i]];
        }
        for (const d of queue) {
          peers[target].applyDelta(d);
          assert.equal(peers[target].applyDelta(d), 0);
        }
      }

      // Final full state-vector catch-up guarantees convergence
      for (let i = 0; i < peers.length; i += 1) {
        for (let j = 0; j < peers.length; j += 1) {
          if (i !== j) {
            peers[j].applyDelta(peers[i].encodeDelta(peers[j].getStateVector()));
          }
        }
      }

      const expected = peers[0].getText();
      for (const peer of peers) {
        assert.equal(peer.getText(), expected);
      }
    } finally {
      for (const peer of peers) {
        peer.destroy();
      }
    }
  }
});

test('checksum depends on visible UTF-8 text, not edit history', async () => {
  const a = await ZorvDoc.create(1n);
  const b = await ZorvDoc.create(2n);
  try {
    assert.equal(a.checksum(), 0x811c9dc5);
    a.insert(0, 'hello');
    assert.equal(a.checksum(), 0x4f9f2cab);
    a.delete(0, 5);
    a.insert(0, 'café😀');
    b.insert(0, 'café');
    b.insert(4, '😀');
    assert.equal(a.checksum(), 0x017b3e54);
    assert.equal(a.checksum(), b.checksum());
    b.delete(4, 2);
    assert.notEqual(a.checksum(), b.checksum());
  } finally {
    a.destroy();
    b.destroy();
  }
});
