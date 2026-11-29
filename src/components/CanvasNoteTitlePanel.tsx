import { useCallback } from 'react';
import { FileText, Image as ImageIcon, Pencil } from 'lucide-react';
import type { Note, NotePatch, UpdateNoteOptions } from '../types';
import { noteDisplayTitle } from '../lib/utils';
import { useNoteTitleEditor } from '../hooks/useNoteTitleEditor';
import { useToast } from '../state/ToastContext';

interface CanvasNoteTitlePanelProps {
  note: Note;
  onUpdateNote: (
    id: string,
    patch: NotePatch,
    options?: UpdateNoteOptions,
  ) => Promise<Note>;
  onEditingChange: (editing: boolean) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

/**
 * Screen-space title panel shown while hovering an inactive note at a zoom
 * level where the inline headers are too small to read. It stays fixed below
 * the app top bar and never scales with the canvas.
 */
export function CanvasNoteTitlePanel({
  note,
  onUpdateNote,
  onEditingChange,
  onPointerEnter,
  onPointerLeave,
}: CanvasNoteTitlePanelProps) {
  const { notify } = useToast();
  const handleSaveError = useCallback(() => {
    notify({ kind: 'error', message: 'This title could not be saved.' });
  }, [notify]);
  const title =
    note.kind === 'image' && !note.title.trim()
      ? 'Canvas image'
      : noteDisplayTitle(note);
  const KindIcon = note.kind === 'image' ? ImageIcon : FileText;
  const editor = useNoteTitleEditor({
    note,
    fallbackTitle: title,
    onUpdateNote,
    onSaveError: handleSaveError,
  });

  const beginEditing = () => {
    onEditingChange(true);
    editor.begin();
  };

  const finishEditing = (save: boolean) => {
    editor.finish(save);
    onEditingChange(false);
  };

  return (
    <div
      className="canvas-note-title-panel"
      role="region"
      aria-label="Note title"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <span className="canvas-note-title-panel-kind" aria-hidden="true">
        <KindIcon size={15} />
      </span>
      <span className="canvas-note-title-panel-divider" aria-hidden="true" />
      {editor.editing ? (
        <input
          ref={editor.inputRef}
          className="canvas-note-title-panel-input"
          value={editor.draft}
          onChange={(event) => editor.updateDraft(event.target.value)}
          onBlur={() => finishEditing(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              finishEditing(true);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              finishEditing(false);
            }
          }}
          aria-label="Note title"
          spellCheck={false}
          maxLength={300}
        />
      ) : (
        <button
          type="button"
          className="canvas-note-title-panel-button"
          onClick={beginEditing}
          title="Click to edit the note title"
        >
          <span className="canvas-note-title-panel-text">{title}</span>
          <Pencil
            size={13}
            className="canvas-note-title-panel-edit"
            aria-hidden="true"
          />
        </button>
      )}
    </div>
  );
}
