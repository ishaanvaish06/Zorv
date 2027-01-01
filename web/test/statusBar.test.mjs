import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { showPanel } from '@codemirror/view';
import { formatCounts, formatPosition, statusBar } from '../.test-dist/ui/statusBar.js';

test('position is one-based and follows the moving end of a selection', () => {
  const doc = 'one\ntwo';
  assert.equal(formatPosition(EditorState.create({ doc })), 'Ln 1, Col 1');
  assert.equal(formatPosition(EditorState.create({ doc, selection: { anchor: 0, head: 6 } })), 'Ln 2, Col 3');
  assert.equal(formatPosition(EditorState.create({ doc: 'hi 👋', selection: { anchor: 5 } })), 'Ln 1, Col 5');
});

test('counts words and characters', () => {
  assert.equal(formatCounts(''), 'Words: 0, Characters: 0');
  assert.equal(formatCounts("# Don't  stop\n- नमस्ते 2"), 'Words: 4, Characters: 24');
});

test('an emoji is one character and not a word', () => {
  assert.equal(formatCounts('hi 👋'), 'Words: 1, Characters: 4');
});

test('ordered-list markers and task checkboxes are not words', () => {
  assert.equal(formatCounts('1. [x] done\n2) two'), 'Words: 2, Characters: 18');
  assert.equal(formatCounts('Released in 2024.'), 'Words: 3, Characters: 17');
});

test('status bar displays counts and updates them live on document edits', (t) => {
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      className: '',
      textContent: '',
      children: [],
      append(...nodes) {
        this.children.push(...nodes);
      },
    }),
  };
  t.after(() => {
    globalThis.document = originalDocument;
  });

  const state = EditorState.create({ doc: 'one two', extensions: [statusBar] });
  const [createPanel] = state.facet(showPanel);
  const panel = createPanel({ state });
  const [, counts] = panel.dom.children;
  assert.equal(counts.textContent, 'Words: 2, Characters: 7');

  const updated = state.update({ changes: { from: 0, insert: 'hi ' } }).state;
  panel.update({ docChanged: true, selectionSet: false, state: updated });
  assert.equal(counts.textContent, 'Words: 3, Characters: 10');

  const selected = updated.update({ selection: { anchor: 0 } }).state;
  panel.update({ docChanged: false, selectionSet: true, state: selected });
  assert.equal(counts.textContent, 'Words: 3, Characters: 10');
});
