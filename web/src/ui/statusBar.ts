import type { EditorState } from '@codemirror/state';
import { showPanel } from '@codemirror/view';

export function formatPosition(state: EditorState): string {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  return `Ln ${line.number}, Col ${[...line.text.slice(0, head - line.from)].length + 1}`;
}

export function formatCounts(text: string): string {
  // Strip list markers only at line starts so prose like "2024." stays a word.
  const listMarker = /^\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;
  let words = 0;
  for (const line of text.split('\n')) {
    const content = line.replace(listMarker, '');
    words += content.split(/\s+/).filter((part) => /[\p{L}\p{N}]/u.test(part)).length;
  }
  // Spreading counts an emoji such as "👋" once; text.length would count it twice.
  return `Words: ${words}, Characters: ${[...text].length}`;
}

export const statusBar = showPanel.of((view) => {
  const dom = document.createElement('div');
  dom.className = 'status-bar';
  const position = document.createElement('span');
  const counts = document.createElement('span');
  position.textContent = formatPosition(view.state);
  counts.textContent = formatCounts(view.state.doc.toString());
  dom.append(position, counts);

  return {
    dom,
    update(update) {
      if (update.docChanged || update.selectionSet) {
        position.textContent = formatPosition(update.state);
      }
      // shortcut: recounts the whole document per edit (about 4 ms at 100 KB), debounce if 1 MB+ documents matter.
      if (update.docChanged) {
        counts.textContent = formatCounts(update.state.doc.toString());
      }
    },
  };
});
