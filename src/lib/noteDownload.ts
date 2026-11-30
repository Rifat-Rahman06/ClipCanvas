import type { Note, NoteContentSnapshot } from '../types';
import { noteDisplayTitle } from './utils';
import {
  htmlToMarkdown,
  markdownToHtml,
  textFromHtmlForCopy,
  type TextFromHtmlOptions,
} from './richText';

export type NoteDownloadFormat = 'markdown' | 'text';

export type LiveNoteContentResolver = (
  noteId: string,
) => NoteContentSnapshot | null;

export interface NoteDownloadFile {
  filename: string;
  /** The exported note without the final trailing newline. */
  text: string;
}

/**
 * TXT downloads keep the structure a text file can still express: task state,
 * image descriptions on their own line, table columns and quotation depth.
 */
const TXT_OPTIONS: TextFromHtmlOptions = {
  taskStatus: true,
  imageBlocks: true,
  tableColumns: true,
  quoteDepth: true,
};

/**
 * The note's canonical source. The live editor snapshot wins while an edit
 * session is open because autosave deliberately does not publish every
 * keystroke back into the React note tree.
 */
export function resolveNoteMarkdown(
  note: Note,
  getLiveContent: LiveNoteContentResolver,
): string {
  const live = getLiveContent(note.id);
  if (live) return live.markdown;
  // The stored source is canonical; contentHtml is only a render cache and
  // must not be re-serialised for copying.
  if (note.content.trim()) return note.content;
  return note.contentHtml ? htmlToMarkdown(note.contentHtml) : '';
}

/**
 * The note as plain text, reusing the clipboard text conversion. The live
 * editor HTML is the most faithful source while editing; stored notes fall
 * back to their rendered HTML and then to the Markdown source.
 */
export function resolveNotePlainText(
  note: Note,
  getLiveContent: LiveNoteContentResolver,
): string {
  const live = getLiveContent(note.id);
  if (live?.html.trim()) return textFromHtmlForCopy(live.html, TXT_OPTIONS);
  if (!live && note.contentHtml?.trim()) {
    return textFromHtmlForCopy(note.contentHtml, TXT_OPTIONS);
  }
  const source = resolveNoteMarkdown(note, getLiveContent);
  return source.trim()
    ? textFromHtmlForCopy(markdownToHtml(source), TXT_OPTIONS)
    : (note.contentText ?? '');
}

/**
 * Builds exactly the same payload used by the single-note download toolbar.
 * Keeping this in one place means batch export cannot drift from the existing
 * per-note filename and content rules.
 */
export function buildNoteDownload(
  note: Note,
  getLiveContent: LiveNoteContentResolver,
  format: NoteDownloadFormat,
): NoteDownloadFile {
  const body = (
    format === 'text'
      ? resolveNotePlainText(note, getLiveContent)
      : resolveNoteMarkdown(note, getLiveContent)
  ).trim();
  const title = note.title.trim();
  const label = title || noteDisplayTitle(note);
  const firstLine =
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  const text =
    title && body && firstLine !== title
      ? `${title}\n\n${body}`
      : body || label;

  return {
    filename: `${label}.${format === 'text' ? 'txt' : 'md'}`,
    text,
  };
}

/**
 * Selected elements are exported in canvas reading order so a batch has a
 * stable, predictable file order regardless of the order they were clicked.
 */
export function buildSelectionDownloads(
  notes: Note[],
  getLiveContent: LiveNoteContentResolver,
  format: NoteDownloadFormat,
): NoteDownloadFile[] {
  return [...notes]
    .sort((a, b) => {
      const aLayout = a.layout ?? { x: 0, y: 0 };
      const bLayout = b.layout ?? { x: 0, y: 0 };
      return (
        aLayout.y - bLayout.y ||
        aLayout.x - bLayout.x ||
        a.title.localeCompare(b.title) ||
        a.id.localeCompare(b.id)
      );
    })
    .map((note) => buildNoteDownload(note, getLiveContent, format));
}
