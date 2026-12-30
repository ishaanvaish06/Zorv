import { selectionPublisher } from '../dist/selection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import {
  computeMinimalDiff,
  remoteCursorsField,
  remoteSyncAnnotation,
  setRemoteCursorsEffect,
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
