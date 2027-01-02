import { selectionPublisher } from '../dist/selection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState, Transaction } from '@codemirror/state';
import type { EditorView, WidgetType } from '@codemirror/view';
import {
  computeMinimalDiff,
  relativeCursorSubscription,
  resolveRemoteCursors,
  remoteCursorsField,
  remoteSyncAnnotation,
  setRemoteCursorsEffect,
  zorvCollab,
  type LocalTextChange,
} from '../dist/index.js';

test('computeMinimalDiff computes tight change ranges and preserves surrogate pairs', () => {
  assert.equal(computeMinimalDiff('abc', 'abc'), null);
  assert.deepEqual(computeMinimalDiff('hello world', 'hello zorv world'), {
    from: 6,
    to: 6,
    insert: 'zorv ',
  });
  assert.deepEqual(computeMinimalDiff('hello world', 'hello'), {
    from: 5,
    to: 11,
    insert: '',
  });
  assert.deepEqual(computeMinimalDiff('😀', '😁'), {
    from: 0,
    to: 2,
    insert: '😁',
  });
});

test('remoteCursorsField sanitizes NaN and applies the last effect', () => {
  const state = EditorState.create({ doc: 'hello', extensions: [remoteCursorsField] });
  const tr = state.update({
    effects: [
      setRemoteCursorsEffect.of([{ peerId: 'peer-1', cursor: Number.NaN, color: '#fff' }]),
      setRemoteCursorsEffect.of([{ peerId: 'peer-2', cursor: 3, color: '#000' }]),
    ],
  });
  assert.equal(tr.state.field(remoteCursorsField).size, 1);
});

test('remote cursors render both selection ranges and cursor widgets', () => {
  const state = EditorState.create({ doc: 'abcdefghij', extensions: [remoteCursorsField] });
  const tr = state.update({
    effects: [setRemoteCursorsEffect.of([
      { peerId: 'peer-a', cursor: 5, anchor: 2, head: 5, color: '#58a6ff' },
      { peerId: 'peer-b', cursor: 8, anchor: 8, head: 8, color: '#3fb950' },
    ])],
  });
  // One mark for peer-a's non-empty selection and one cursor widget per peer.
  assert.equal(tr.state.field(remoteCursorsField).size, 3);
});

test('remote selections normalize direction and clamp offsets to the document', () => {
  const state = EditorState.create({ doc: 'abcdef', extensions: [remoteCursorsField] });
  const tr = state.update({
    effects: [setRemoteCursorsEffect.of([
      { peerId: 'peer-a', cursor: 99, anchor: 5, head: 2, color: '#58a6ff' },
    ])],
  });
  const decorations = tr.state.field(remoteCursorsField);
  assert.equal(decorations.size, 2);
  const ranges: Array<{ from: number; to: number }> = [];
  decorations.between(0, 6, (from, to) => {
    ranges.push({ from, to });
  });
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  assert.deepEqual(ranges, [{ from: 2, to: 2 }, { from: 2, to: 5 }]);
});

test('remote decorations reject invalid peer identities and sanitize peer colors', () => {
  const state = EditorState.create({ doc: 'abcdef', extensions: [remoteCursorsField] });
  const next = state.update({
    effects: [setRemoteCursorsEffect.of([
      { peerId: '', cursor: 2, anchor: 1, head: 2, color: '#fff' },
      { peerId: 'peer-safe', cursor: 4, anchor: 1, head: 4, color: 'red; background:url(javascript:alert(1))' },
    ])],
  }).state;
  const decorations = next.field(remoteCursorsField);
  assert.equal(decorations.size, 2);
  let markStyle = '';
  decorations.between(0, 6, (_from, _to, value) => {
    if (value.spec.class === 'cm-remote-selection') {
      markStyle = value.spec.attributes?.style ?? '';
    }
  });
  assert.equal(markStyle, '--peer-color: #58a6ff');
});

test('remote decorations map through local document changes', () => {
  const state = EditorState.create({ doc: 'abcdef', extensions: [remoteCursorsField] });
  const withPeer = state.update({
    effects: [setRemoteCursorsEffect.of([
      { peerId: 'peer-a', cursor: 4, anchor: 2, head: 4, color: '#58a6ff' },
    ])],
  }).state;
  const edited = withPeer.update({ changes: { from: 0, to: 0, insert: 'XX' } }).state;
  const ranges: Array<{ from: number; to: number }> = [];
  edited.field(remoteCursorsField).between(0, edited.doc.length, (from, to) => {
    ranges.push({ from, to });
  });
  assert.deepEqual(ranges, [{ from: 4, to: 6 }, { from: 6, to: 6 }]);
});

test('empty peer updates clear all stale remote decorations', () => {
  const state = EditorState.create({ doc: 'hello', extensions: [remoteCursorsField] });
  const withPeer = state.update({
    effects: [setRemoteCursorsEffect.of([
      { peerId: 'peer-a', cursor: 2, anchor: 1, head: 2, color: '#58a6ff' },
    ])],
  }).state;
  const cleared = withPeer.update({ effects: [setRemoteCursorsEffect.of([])] }).state;
  assert.equal(cleared.field(remoteCursorsField).size, 0);
});

test('remoteSyncAnnotation distinguishes remote sync from local edits', () => {
  const localChanges: LocalTextChange[] = [];
  let state = EditorState.create({ doc: 'hello' });

  const localTr = state.update({ changes: { from: 5, to: 5, insert: '!' } });
  state = localTr.state;
  if (localTr.docChanged && !localTr.annotation(remoteSyncAnnotation)) {
    localTr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      localChanges.push({ fromA, toA, inserted: inserted.toString() });
    });
  }
  assert.deepEqual(localChanges, [{ fromA: 5, toA: 5, inserted: '!' }]);

  const remoteTr = state.update({
    changes: { from: 0, to: 0, insert: '>> ' },
    annotations: remoteSyncAnnotation.of(true),
  });
  state = remoteTr.state;
  assert.equal(Boolean(remoteTr.annotation(remoteSyncAnnotation)), true);
  assert.equal(state.doc.toString(), '>> hello!');
});

test('remoteSyncAnnotation transactions are excluded from local undo history', () => {
  let state = EditorState.create({
    doc: 'hello',
    extensions: [zorvCollab({ applyLocalChanges: () => {} })],
  });

  // Remote peer edit annotated with remoteSyncAnnotation must have addToHistory=false.
  const remoteTr = state.update({
    changes: { from: 5, to: 5, insert: ' world' },
    annotations: remoteSyncAnnotation.of(true),
  });
  assert.equal(remoteTr.annotation(Transaction.addToHistory), false);
  state = remoteTr.state;
  assert.equal(state.doc.toString(), 'hello world');

  // Local edit must remain eligible for undo history (addToHistory not false).
  const localTr = state.update({
    changes: { from: 11, to: 11, insert: '!' },
  });
  assert.notEqual(localTr.annotation(Transaction.addToHistory), false);
  state = localTr.state;
  assert.equal(state.doc.toString(), 'hello world!');
});

test('selection updates wait for a quiet period and keep the latest direction', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: number[][] = [];
  const publisher = selectionPublisher((a, h) => sent.push([a, h]), 50);
  publisher.send(1, 3);
  t.mock.timers.tick(40);
  publisher.send(5, 2);
  t.mock.timers.tick(49);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [[5, 2]]);
});

test('destroying one editor cancels only its own pending selection', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: number[] = [];
  const publish = (_anchor: number, head: number) => sent.push(head);
  const a = selectionPublisher(publish, 10);
  const b = selectionPublisher(publish, 10);
  a.send(1, 1);
  b.send(2, 2);
  a.destroy();
  t.mock.timers.tick(10);
  assert.deepEqual(sent, [2]);
});

test('relative selections resolve against the latest snapshot without changing editor text', () => {
  const positions = new Map([['a', 2], ['b', 4]]);
  const resolve = (id: string) => positions.get(id) ?? null;
  const peer = { peerId: 'p', name: 'Alex', color: '#336699', head: 'a', anchor: 'b' };
  const peers = resolveRemoteCursors([peer], resolve);
  assert.deepEqual(peers, [{ ...peer, cursor: 2, head: 2, anchor: 4 }]);
  const state = EditorState.create({ doc: '😀ab', extensions: remoteCursorsField });
  const tr = state.update({ effects: setRemoteCursorsEffect.of(peers) });
  assert.equal(tr.docChanged, false);
  assert.equal(tr.state.field(remoteCursorsField).size, 2);
  positions.delete('b');
  positions.set('a', 0);
  assert.deepEqual(resolveRemoteCursors([peer], resolve), [{ ...peer, cursor: 0, head: 0, anchor: 0 }]);
  positions.delete('a');
  assert.deepEqual(resolveRemoteCursors([peer], resolve), []);
});

test('relative awareness updates clear missing peers and preserve subscription cleanup', () => {
  let send: ((peers: { peerId: string; color: string; head: string }[]) => void) | undefined;
  const subscribe = relativeCursorSubscription<string>((listener) => {
    send = listener;
    return () => { send = undefined; };
  }, (id) => id === 'known' ? 2 : null);
  let state = EditorState.create({ doc: '😀a', extensions: remoteCursorsField });
  const stop = subscribe((peers) => {
    const tr = state.update({ effects: setRemoteCursorsEffect.of(peers) });
    assert.equal(tr.docChanged, false);
    assert.equal(tr.selection, undefined);
    state = tr.state;
  });
  const peer = { peerId: 'p', color: '#123', head: 'known' };
  send!([peer]);
  assert.equal(state.field(remoteCursorsField).size, 1);
  send!([{ ...peer, head: 'missing' }]);
  assert.equal(state.field(remoteCursorsField).size, 0);
  stop();
  assert.equal(send, undefined);
});

test('invalid resolved offsets never create a cursor at the start of the document', () => {
  const peers = [NaN, Infinity, -1, 1.5].map(head => ({ peerId: 'p', color: '#fff', head }));
  assert.deepEqual(resolveRemoteCursors(peers, value => value), []);
});

test('remote cursor badge truncates peer names by code point without splitting surrogate pairs', () => {
  const originalDocument = globalThis.document;
  const createNode = () => {
    const classes = new Set<string>();
    return {
      className: '',
      textContent: '',
      children: [] as unknown[],
      style: { setProperty: () => {} },
      classList: { add: (name: string) => { classes.add(name); } },
      appendChild(child: unknown) { this.children.push(child); return child; },
    };
  };
  globalThis.document = { createElement: () => createNode() } as unknown as Document;
  try {
    const renderLabel = (name: string | undefined, peerId = 'peer-fallback-id') => {
      const state = EditorState.create({
        doc: 'hello',
        extensions: remoteCursorsField,
      }).update({
        effects: setRemoteCursorsEffect.of([{ peerId, name, cursor: 1, color: '#336699' }]),
      }).state;
      let widget: WidgetType | undefined;
      state.field(remoteCursorsField).between(0, 5, (_from, _to, value) => {
        widget = (value.spec as { widget?: WidgetType }).widget;
      });
      assert.ok(widget);
      const dom = widget.toDOM({} as EditorView) as unknown as { children: Array<{ textContent: string }> };
      return dom.children[0].textContent;
    };

    const emojiAtBoundary = `${'a'.repeat(31)}😀`;
    assert.equal(renderLabel(emojiAtBoundary), emojiAtBoundary);
    assert.equal(renderLabel(`  ${emojiAtBoundary}ignored  `), emojiAtBoundary);
    assert.equal(renderLabel('   ', 'peer-123456789'), 'peer-123');
  } finally {
    globalThis.document = originalDocument;
  }
});
