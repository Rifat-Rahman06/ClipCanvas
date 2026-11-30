/**
 * Chrome's File System Access pickers accept a `startIn` hint. We persist the
 * last chosen handle in IndexedDB (handles cannot be serialized into
 * chrome.storage) so the next picker opens in the same place. A fresh install
 * or cleared extension data falls back to the browser's Downloads folder.
 */

const DATABASE_NAME = 'clipcanvas.picker-locations';
const DATABASE_VERSION = 1;
const STORE_NAME = 'handles';

export type PickerLocationKey = 'directory' | 'files';
export type PickerStartIn = FileSystemHandle | 'downloads';

interface StoredPickerLocation {
  handle: FileSystemHandle;
  updatedAt: string;
}

let databasePromise: Promise<IDBDatabase | null> | null = null;

function openLocationDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (databasePromise) return databasePromise;

  databasePromise = new Promise<IDBDatabase | null>((resolve) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    // Remembering a location is a convenience, never a requirement. Any
    // storage problem (private mode, quota, blocked upgrade) must not prevent
    // an export or import from running.
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });

  return databasePromise;
}

function isFileSystemHandle(value: unknown): value is FileSystemHandle {
  if (typeof value !== 'object' || value === null) return false;
  const handle = value as Partial<FileSystemHandle>;
  return (
    (handle.kind === 'file' || handle.kind === 'directory') &&
    typeof handle.name === 'string'
  );
}

function isStoredPickerLocation(value: unknown): value is StoredPickerLocation {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<StoredPickerLocation>;
  return isFileSystemHandle(record.handle) && typeof record.updatedAt === 'string';
}

async function readStoredHandle(
  key: PickerLocationKey,
): Promise<FileSystemHandle | null> {
  const database = await openLocationDatabase();
  if (!database) return null;

  return new Promise<FileSystemHandle | null>((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readonly');
      const request = transaction.objectStore(STORE_NAME).get(key);
      request.onsuccess = () => {
        const stored: unknown = request.result;
        resolve(isStoredPickerLocation(stored) ? stored.handle : null);
      };
      request.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Stores the handle chosen by a picker. Failures are intentionally silent. */
export async function rememberPickerLocation(
  key: PickerLocationKey,
  handle: FileSystemHandle,
): Promise<void> {
  if (!isFileSystemHandle(handle)) return;
  const database = await openLocationDatabase();
  if (!database) return;

  const record: StoredPickerLocation = {
    handle,
    updatedAt: new Date().toISOString(),
  };

  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put(record, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => {
        resolve();
      };
      transaction.onabort = () => {
        resolve();
      };
    } catch {
      resolve();
    }
  });
}

/**
 * The next picker should start at the last location for this key, or at the
 * browser's Downloads folder when nothing has been remembered yet.
 */
export async function getPickerStartIn(
  key: PickerLocationKey,
): Promise<PickerStartIn> {
  const handle = await readStoredHandle(key);
  if (!handle) return 'downloads';
  if (key === 'directory' && handle.kind !== 'directory') return 'downloads';
  return handle;
}

/** Test helper; clearing extension data removes this IndexedDB database. */
export async function clearRememberedPickerLocations(): Promise<void> {
  const database = await openLocationDatabase();
  if (!database) return;

  await new Promise<void>((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => {
        resolve();
      };
      transaction.onabort = () => {
        resolve();
      };
    } catch {
      resolve();
    }
  });
}

export function isPickerAbort(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Retries without the remembered handle if it is stale (for example the folder
 * was deleted or its permission was revoked), then finally without `startIn`
 * for browsers that do not support the option. A user cancellation is never
 * retried.
 */
async function openWithLocationFallback<T>(
  pick: (startIn: PickerStartIn | undefined) => Promise<T>,
  startIn: PickerStartIn,
): Promise<T> {
  const attempts: Array<PickerStartIn | undefined> = [];
  if (startIn !== 'downloads') attempts.push(startIn);
  attempts.push('downloads', undefined);

  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await pick(attempt);
    } catch (error) {
      if (isPickerAbort(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Opens Chrome's directory picker at the last remembered folder, or Downloads
 * on first use. The chosen folder becomes the start location for next time.
 */
export async function showRememberedDirectoryPicker(
  id: string,
): Promise<FileSystemDirectoryHandle> {
  if (typeof window.showDirectoryPicker !== 'function') {
    throw new Error(
      'Folder downloads are not available in this browser. Use a current version of Chrome or Edge.',
    );
  }

  const startIn = await getPickerStartIn('directory');
  const directory = await openWithLocationFallback(
    (nextStartIn) =>
      window.showDirectoryPicker!({
        id,
        mode: 'readwrite',
        startIn: nextStartIn,
      }),
    startIn,
  );
  await rememberPickerLocation('directory', directory);
  return directory;
}
