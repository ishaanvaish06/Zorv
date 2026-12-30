import type { EditorState } from '@codemirror/state';
import { showPanel } from '@codemirror/view';

export function formatPosition(state: EditorState): string {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  return `Ln ${line.number}, Col ${[...line.text.slice(0, head - line.from)].length + 1}`;
}

export function formatCounts(text: string): string {
  // Skip standalone Markdown markers such as "#", "-", "1." and "[x]".
  const words = text
    .split(/\s+/)
    .filter((part) => /[\p{L}\p{N}]/u.test(part))
    .filter((part) => !/^\d+[.)]$/.test(part) && !/^\[[ xX]\]$/.test(part)).length;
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
