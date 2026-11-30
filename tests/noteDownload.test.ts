import { describe, expect, it } from 'vitest';
import type { Note, NoteContentSnapshot } from '../src/types';
import {
  buildNoteDownload,
  buildSelectionDownloads,
  resolveNoteMarkdown,
} from '../src/lib/noteDownload';
import { normalizeBatchFileName } from '../src/services/import-export/batchDownload';
import {
  saveBatchFilesToDirectory,
  type BatchExportFile,
} from '../src/services/import-export/batchDownload';

function makeNote(overrides: Partial<Note> & Pick<Note, 'id'>): Note {
  return {
    projectId: 'project-1',
    canvasId: 'canvas-1',
    title: 'Note',
    content: 'Body',
    contentHtml: '<p>Body</p>',
    contentText: 'Body',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    layout: { x: 0, y: 0, width: 430, height: 200, zIndex: 1 },
    ...overrides,
  };
}

const noLiveContent = () => null;

describe('buildNoteDownload', () => {
  it('keeps the existing single-note Markdown format', () => {
    const note = makeNote({ id: 'one', title: 'Research', content: 'Body text' });
    expect(buildNoteDownload(note, noLiveContent, 'markdown')).toEqual({
      filename: 'Research.md',
      text: 'Research\n\nBody text',
    });
  });

  it('falls back to the display title for an untitled empty note', () => {
    const note = makeNote({
      id: 'empty',
      title: '',
      content: '',
      contentHtml: '',
      contentText: '',
    });
    expect(buildNoteDownload(note, noLiveContent, 'markdown')).toEqual({
      filename: 'Untitled note.md',
      text: 'Untitled note',
    });
  });

  it('creates plain-text files with the .txt extension', () => {
    const note = makeNote({
      id: 'text',
      title: 'Plan',
      content: '**bold**',
      contentHtml: '<p><strong>bold</strong></p>',
      contentText: 'bold',
    });
    expect(buildNoteDownload(note, noLiveContent, 'text')).toEqual({
      filename: 'Plan.txt',
      text: 'Plan\n\nbold',
    });
  });

  it('prefers live editor content over the persisted note', () => {
    const note = makeNote({ id: 'live', title: 'Live', content: 'Saved' });
    const live: NoteContentSnapshot = {
      markdown: 'Unsaved edit',
      html: '<p>Unsaved edit</p>',
      text: 'Unsaved edit',
    };
    expect(resolveNoteMarkdown(note, () => live)).toBe('Unsaved edit');
    expect(buildNoteDownload(note, () => live, 'markdown').text).toBe(
      'Live\n\nUnsaved edit',
    );
  });
});

describe('buildSelectionDownloads', () => {
  it('exports every selected note in canvas reading order', () => {
    const notes = [
      makeNote({ id: 'bottom', title: 'Bottom', layout: { x: 200, y: 300, width: 430, height: 200, zIndex: 1 } }),
      makeNote({ id: 'top-right', title: 'Top right', layout: { x: 500, y: 10, width: 430, height: 200, zIndex: 1 } }),
      makeNote({ id: 'top-left', title: 'Top left', layout: { x: 10, y: 10, width: 430, height: 200, zIndex: 1 } }),
    ];

    expect(
      buildSelectionDownloads(notes, noLiveContent, 'markdown').map(
        (file) => file.filename,
      ),
    ).toEqual(['Top left.md', 'Top right.md', 'Bottom.md']);
  });

  it('uses the selected format for every file', () => {
    const notes = [
      makeNote({ id: 'a', title: 'Alpha' }),
      makeNote({ id: 'b', title: 'Beta' }),
    ];
    expect(
      buildSelectionDownloads(notes, noLiveContent, 'text').map(
        (file) => file.filename,
      ),
    ).toEqual(['Alpha.txt', 'Beta.txt']);
  });
});

describe('normalizeBatchFileName', () => {
  it('preserves the chosen file extension', () => {
    expect(normalizeBatchFileName('Research.md', 0)).toBe('Research.md');
    expect(normalizeBatchFileName('Research.txt', 0)).toBe('Research.txt');
  });

  it('sanitizes invalid characters and trailing dots', () => {
    expect(normalizeBatchFileName('A/B:C?.md', 0)).toBe('A-B-C-.md');
    expect(normalizeBatchFileName('Trailing...md', 0)).toBe('Trailing.md');
  });

  it('avoids reserved Windows device names', () => {
    expect(normalizeBatchFileName('CON.md', 0)).toBe('CON-note.md');
  });
});

function fakeDirectory(existing: string[] = []) {
  const files = new Map<string, string>(
    existing.map((filename) => [filename, 'existing content']),
  );
  const handle = {
    name: 'Destination',
    getFileHandle: async (filename: string, options?: { create?: boolean }) => {
      if (!files.has(filename)) {
        if (!options?.create) {
          const error = new Error('not found');
          error.name = 'NotFoundError';
          throw error;
        }
        files.set(filename, '');
      }
      return {
        name: filename,
        createWritable: async () => ({
          write: async (contents: string) => {
            files.set(filename, contents);
          },
          close: async () => undefined,
          abort: async () => undefined,
        }),
      };
    },
  } as unknown as FileSystemDirectoryHandle;
  return { handle, files };
}

describe('saveBatchFilesToDirectory', () => {
  it('never overwrites existing files and suffixes duplicate names', async () => {
    const { handle, files } = fakeDirectory(['Alpha.md']);
    const downloads: BatchExportFile[] = [
      { filename: 'Alpha.md', text: 'First' },
      { filename: 'Alpha.md', text: 'Second' },
      { filename: 'Beta.txt', text: 'Plain' },
    ];

    const result = await saveBatchFilesToDirectory(handle, downloads);

    expect(result.saved).toEqual([
      'Alpha (2).md',
      'Alpha (3).md',
      'Beta.txt',
    ]);
    expect(result.failed).toEqual([]);
    expect(files.get('Alpha.md')).toBe('existing content');
    expect(files.get('Alpha (2).md')).toBe('First\n');
    expect(files.get('Alpha (3).md')).toBe('Second\n');
    expect(files.get('Beta.txt')).toBe('Plain\n');
  });
});
