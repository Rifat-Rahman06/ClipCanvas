import { useCallback, useEffect, useRef, useState } from 'react';
import type { Note, NotePatch, UpdateNoteOptions } from '../types';

interface NoteTitleEditorOptions {
  note: Note;
  /** Title shown when the note has no saved title yet. */
  fallbackTitle: string;
  onUpdateNote: (
    id: string,
    patch: NotePatch,
    options?: UpdateNoteOptions,
  ) => Promise<Note>;
  onSaveError?: () => void;
  onCommit?: (title: string) => void;
}

/**
 * Shared title editing state for the inline note header and the canvas hover
 * panel. Titles are metadata, so they are saved with a direct patch instead of
 * going through the note body's autosave queue.
 */
export function useNoteTitleEditor({
  note,
  fallbackTitle,
  onUpdateNote,
  onSaveError,
  onCommit,
}: NoteTitleEditorOptions) {
  const savedTitle = note.title.trim();
  const initialTitle = savedTitle || fallbackTitle;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(initialTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const editingRef = useRef(false);
  const draftRef = useRef(initialTitle);

  useEffect(() => {
    if (editing) return;
    draftRef.current = initialTitle;
    setDraft(initialTitle);
  }, [editing, initialTitle]);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, [editing]);

  const updateDraft = useCallback((value: string) => {
    draftRef.current = value;
    setDraft(value);
  }, []);

  const begin = useCallback(() => {
    editingRef.current = true;
    draftRef.current = initialTitle;
    setDraft(initialTitle);
    setEditing(true);
  }, [initialTitle]);

  const finish = useCallback(
    (save: boolean) => {
      if (!editingRef.current) return;
      editingRef.current = false;
      setEditing(false);
      const next = draftRef.current.trim();
      if (!save || !next || next === note.title) return;
      // The fallback is only a readable stand-in; do not persist it as a real
      // title unless the user actually changed it.
      if (!savedTitle && next === fallbackTitle) return;
      onCommit?.(next);
      void onUpdateNote(note.id, { title: next }).catch(() => onSaveError?.());
    },
    [
      fallbackTitle,
      note.id,
      note.title,
      onCommit,
      onSaveError,
      onUpdateNote,
      savedTitle,
    ],
  );

  return { editing, draft, updateDraft, inputRef, begin, finish };
}
