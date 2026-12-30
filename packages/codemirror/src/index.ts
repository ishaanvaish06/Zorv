import { selectionPublisher } from './selection.js';
import { Annotation, StateEffect, StateField, type AnnotationType, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';

export interface LocalTextChange {
  fromA: number;
  toA: number;
  inserted: string;
}

export interface RemotePeerCursor {
  peerId: string;
  cursor: number;
  /** Selection anchor in document UTF-16 offsets. Defaults to cursor. */
  anchor?: number;
  /** Selection head in document UTF-16 offsets. Defaults to cursor. */
  head?: number;
  color: string;
}

export interface ZorvCollabDoc {
  applyLocalChanges: (changes: LocalTextChange[]) => void | Promise<void>;
}

export interface ZorvAwareness {
  setLocalCursor?: (offset: number) => void;
  setLocalSelection?: (anchor: number, head: number) => void;
  subscribe?: (listener: (peers: RemotePeerCursor[]) => void) => () => void;
}

export interface ZorvCollabOptions {
  /** Wait for this much idle time before publishing the latest selection. Defaults to immediate. */
  awarenessDebounceMs?: number;
  remoteSyncAnnotation?: AnnotationType<boolean>;
}

export const remoteSyncAnnotation = Annotation.define<boolean>();

export const setRemoteCursorsEffect = StateEffect.define<RemotePeerCursor[]>();

class RemoteCursorWidget extends WidgetType {
  constructor(
    private readonly peer: RemotePeerCursor,
    private readonly labelBelow = false,
  ) {
    super();
  }

  eq(other: RemoteCursorWidget): boolean {
    return (
      other.peer.peerId === this.peer.peerId &&
      other.peer.cursor === this.peer.cursor &&
      other.peer.anchor === this.peer.anchor &&
      other.peer.head === this.peer.head &&
      other.peer.color === this.peer.color &&
      other.labelBelow === this.labelBelow
    );
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement('span');
    wrapper.className = 'cm-remote-cursor';
    wrapper.style.setProperty('--peer-color', this.peer.color);

    const label = document.createElement('span');
    label.className = 'cm-remote-cursor-label';

    if (this.labelBelow) {
      label.classList.add('cm-remote-cursor-label-below');
    }

    label.textContent = this.peer.peerId.slice(0, 8);
    wrapper.appendChild(label);

    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

type DecorationSetType = ReturnType<typeof Decoration.set>;

function finiteOffset(value: unknown, fallback: number, docLength: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(docLength, Math.trunc(value)));
}

// Presence is received from other clients. Restrict colors to simple CSS color
// tokens so an untrusted peer cannot inject arbitrary declarations into marks.
function safePeerColor(color: string): string {
  return /^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(color) ? color : '#58a6ff';
}

function buildCursorDecorations(
  peers: RemotePeerCursor[],
  doc: Text,
): DecorationSetType {
  const ranges: Range<Decoration>[] = [];
  const docLength = doc.length;

  for (const peer of peers) {
    if (!peer || typeof peer.peerId !== 'string' || peer.peerId.length === 0) {
      continue;
    }

    const color = safePeerColor(
      typeof peer.color === 'string' ? peer.color : '#58a6ff',
    );

    const cursor = finiteOffset(peer.cursor, 0, docLength);
    const anchor = finiteOffset(peer.anchor, cursor, docLength);
    const head = finiteOffset(peer.head, cursor, docLength);

    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);

    if (from < to) {
      ranges.push(
        Decoration.mark({
          class: 'cm-remote-selection',
          attributes: { style: `--peer-color: ${color}` },
        }).range(from, to),
      );
    }

    const labelBelow = doc.lineAt(head).number === 1;

    ranges.push(
      Decoration.widget({
        widget: new RemoteCursorWidget(
          { ...peer, color, cursor: head, anchor, head },
          labelBelow,
        ),
        side: 1,
      }).range(head),
    );
  }

  ranges.sort(
    (a, b) =>
      a.from - b.from ||
      a.value.startSide - b.value.startSide ||
      a.to - b.to,
  );

  return Decoration.set(ranges, true);
}

export const remoteCursorsField = StateField.define<DecorationSetType>({
  create() {
    return Decoration.none;
  },

  update(decorations, tr) {
    let latestPeers: RemotePeerCursor[] | null = null;

    for (const effect of tr.effects) {
      if (effect.is(setRemoteCursorsEffect)) {
        latestPeers = effect.value;
      }
    }

    if (latestPeers !== null) {
      return buildCursorDecorations(latestPeers, tr.newDoc);
    }

    if (tr.docChanged) {
      return decorations.map(tr.changes);
    }

    return decorations;
  },

  provide: (field) => EditorView.decorations.from(field),
});

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function computeMinimalDiff(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) {
    return null;
  }
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start += 1;
  }
  if (
    start > 0 &&
    ((start < prev.length && isLowSurrogate(prev.charCodeAt(start))) ||
      (start < next.length && isLowSurrogate(next.charCodeAt(start)))) &&
    isHighSurrogate(prev.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (prevEnd > start && nextEnd > start && prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  if (
    ((prevEnd > start && prevEnd < prev.length && isHighSurrogate(prev.charCodeAt(prevEnd - 1)) && isLowSurrogate(prev.charCodeAt(prevEnd))) ||
      (nextEnd > start && nextEnd < next.length && isHighSurrogate(next.charCodeAt(nextEnd - 1)) && isLowSurrogate(next.charCodeAt(nextEnd))))
  ) {
    prevEnd += 1;
    nextEnd += 1;
  }
  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  };
}

export function applyRemoteTextToView(
  view: EditorView,
  nextText: string,
  syncAnnotation: AnnotationType<boolean> = remoteSyncAnnotation,
): void {
  if (view.composing) {
    return;
  }
  const currentText = view.state.doc.toString();
  const diff = computeMinimalDiff(currentText, nextText);
  if (!diff) {
    return;
  }
  view.dispatch({
    changes: diff,
    annotations: syncAnnotation.of(true),
  });
}

export function setViewText(
  view: EditorView,
  text: string,
  syncAnnotation: AnnotationType<boolean> = remoteSyncAnnotation,
): void {
  const currentText = view.state.doc.toString();
  if (currentText === text) {
    return;
  }
  view.dispatch({
    changes: { from: 0, to: currentText.length, insert: text },
    annotations: syncAnnotation.of(true),
  });
}

export function updateRemoteCursors(view: EditorView, peers: RemotePeerCursor[]): void {
  view.dispatch({
    effects: setRemoteCursorsEffect.of(peers),
  });
}

export function zorvCollab(
  doc: ZorvCollabDoc,
  awareness?: ZorvAwareness | null,
  options?: ZorvCollabOptions,
): Extension {
  const syncMarker = options?.remoteSyncAnnotation ?? remoteSyncAnnotation;

  const delay = options?.awarenessDebounceMs ?? 0;
  const publish = (anchor: number, head: number) => {
    if (awareness?.setLocalSelection) {
      awareness.setLocalSelection(anchor, head);
    } else {
      awareness?.setLocalCursor?.(head);
    }
  };
  const delayed = delay > 0 && (awareness?.setLocalSelection || awareness?.setLocalCursor)
    ? ViewPlugin.define(() => selectionPublisher(publish, delay))
    : null;

  const updateListener = EditorView.updateListener.of((update) => {
    if (update.docChanged) {
      const edits: LocalTextChange[] = [];
      for (const tr of update.transactions) {
        if (!tr.docChanged || tr.annotation(syncMarker)) {
          continue;
        }
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          edits.push({
            fromA,
            toA,
            inserted: inserted.toString(),
          });
        });
      }
      if (edits.length > 0) {
        void doc.applyLocalChanges(edits);
      }
    }

    if (update.selectionSet || update.docChanged) {
      const { anchor, head } = update.state.selection.main;
      if (delayed) {
        update.view.plugin(delayed)?.send(anchor, head);
      } else {
        publish(anchor, head);
      }
    }
  });

  const extensions: Extension[] = [remoteCursorsField, updateListener];

  if (delayed) extensions.push(delayed);

  if (awareness?.subscribe) {
    const subscribe = awareness.subscribe;
    const awarenessPlugin = ViewPlugin.fromClass(
      class {
        private readonly unsubscribe: () => void;
        private destroyed = false;

        constructor(view: EditorView) {
          this.unsubscribe = subscribe((peers) => {
            queueMicrotask(() => {
              if (!this.destroyed) {
                updateRemoteCursors(view, peers);
              }
            });
          });
        }

        destroy(): void {
          this.destroyed = true;
          this.unsubscribe();
        }
      },
    );
    extensions.push(awarenessPlugin);
  }

  return extensions;
}
