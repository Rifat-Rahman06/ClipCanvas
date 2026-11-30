import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearRememberedPickerLocations,
  getPickerStartIn,
  rememberPickerLocation,
} from '../src/services/import-export/pickerLocation';

function directoryHandle(name: string): FileSystemDirectoryHandle {
  return { kind: 'directory', name } as unknown as FileSystemDirectoryHandle;
}

function fileHandle(name: string): FileSystemFileHandle {
  return { kind: 'file', name } as unknown as FileSystemFileHandle;
}

describe('remembered picker locations', () => {
  beforeEach(async () => {
    await clearRememberedPickerLocations();
  });

  it('starts in Downloads when no folder has been chosen yet', async () => {
    await expect(getPickerStartIn('directory')).resolves.toBe('downloads');
    await expect(getPickerStartIn('files')).resolves.toBe('downloads');
  });

  it('remembers the last chosen folder', async () => {
    await rememberPickerLocation('directory', directoryHandle('Exports'));

    await expect(getPickerStartIn('directory')).resolves.toMatchObject({
      kind: 'directory',
      name: 'Exports',
    });
    // A folder choice never changes the file-picker start location.
    await expect(getPickerStartIn('files')).resolves.toBe('downloads');
  });

  it('remembers the last picked file separately', async () => {
    await rememberPickerLocation('files', fileHandle('Research.md'));
    await rememberPickerLocation('directory', directoryHandle('Exports'));

    await expect(getPickerStartIn('files')).resolves.toMatchObject({
      kind: 'file',
      name: 'Research.md',
    });
    await expect(getPickerStartIn('directory')).resolves.toMatchObject({
      kind: 'directory',
      name: 'Exports',
    });
  });

  it('ignores a mismatched handle kind and falls back to Downloads', async () => {
    await rememberPickerLocation('directory', fileHandle('Research.md'));

    await expect(getPickerStartIn('directory')).resolves.toBe('downloads');
  });
});
