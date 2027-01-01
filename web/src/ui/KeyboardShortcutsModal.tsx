
import { useEffect, useRef } from 'react';

interface KeyboardShortcutsModalProps {
  onClose: () => void;
}

export function KeyboardShortcutsModal({ onClose }: KeyboardShortcutsModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key !== 'Tab') return;

      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
      );

      if (!focusable?.length) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose]);

  return (
    <div
      className="shortcuts-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        aria-describedby="shortcuts-description"
      >
        <div className="shortcuts-header">
          <div>
            <h2 id="shortcuts-title">Keyboard shortcuts</h2>
            <p id="shortcuts-description">
              Quick reference for editing and collaboration.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="btn"
            aria-label="Close keyboard shortcuts"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="shortcuts-section">
          <h3>Editor</h3>
          <div className="shortcut-row">
            <span>Undo</span>
            <kbd>Ctrl</kbd> + <kbd>Z</kbd>
            <span className="shortcut-alt">or</span>
            <kbd>⌘</kbd> + <kbd>Z</kbd>
          </div>
          <div className="shortcut-row">
            <span>Redo</span>
            <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd>
            <span className="shortcut-alt">or</span>
            <kbd>⌘</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd>
          </div>
          <div className="shortcut-row">
            <span>Redo (Windows alternative)</span>
            <kbd>Ctrl</kbd> + <kbd>Y</kbd>
          </div>
        </div>

        <div className="shortcuts-section">
          <h3>Room sharing</h3>
          <div className="shortcut-row">
            <span>Copy room link</span>
            <span className="shortcut-toolbar">Copy Room Link button</span>
          </div>
        </div>

        <p className="shortcuts-hint">
          Press <kbd>?</kbd> anytime outside the editor to open this cheatsheet.
        </p>
      </div>
    </div>
  );
}
