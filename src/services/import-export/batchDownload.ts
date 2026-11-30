import { safeDownloadName } from './download';
import { showRememberedDirectoryPicker } from './pickerLocation';

export const BATCH_EXPORT_JOB_KEY = 'clipcanvas.batchExport.pending';
export const BATCH_EXPORT_QUERY_PARAM = 'batch-export';
export const BATCH_EXPORT_PICKER_ID = 'clipcanvas-batch-export';

export interface BatchExportFile {
  filename: string;
  /** File contents without the final trailing newline. */
  text: string;
}

export interface BatchExportJob {
  id: string;
  createdAt: string;
  canvasName: string;
  files: BatchExportFile[];
}

export interface BatchSaveFailure {
  filename: string;
  message: string;
}

export interface BatchSaveResult {
  directoryName: string;
  saved: string[];
  failed: BatchSaveFailure[];
}

export type BatchExportRequestResult =
  | { mode: 'tab' }
  | { mode: 'saved'; result: BatchSaveResult };

const WRITE_PERMISSION = { mode: 'readwrite' as const };
const RESERVED_WINDOWS_NAME =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function supportsDirectoryPicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.showDirectoryPicker === 'function'
  );
}

function extensionBatchExportAvailable(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.storage?.local) &&
    typeof chrome.tabs?.create === 'function' &&
    typeof chrome.runtime?.getURL === 'function'
  );
}

export function isBatchExportAbort(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

export function batchExportErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'The batch export could not be completed.';
}

/**
 * Chrome's directory picker is unreliable in side panels and popups (a
 * selected folder can still come back as AbortError, crbug.com/40240444).
 * A full extension tab is the reliable context, so the panel stages the
 * prepared files and opens this dedicated export tab.
 */
export async function openBatchExportTab(
  files: BatchExportFile[],
  canvasName: string,
): Promise<void> {
  if (files.length === 0) {
    throw new Error('Select at least two elements to download.');
  }

  const job: BatchExportJob = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    canvasName,
    files,
  };

  await chrome.storage.local.set({ [BATCH_EXPORT_JOB_KEY]: job });

  try {
    await chrome.tabs.create({
      url: chrome.runtime.getURL(
        `index.html?${BATCH_EXPORT_QUERY_PARAM}=${encodeURIComponent(job.id)}`,
      ),
      active: true,
    });
  } catch (error) {
    await clearBatchExportJob().catch(() => undefined);
    throw error;
  }
}

function isBatchExportJob(value: unknown): value is BatchExportJob {
  if (typeof value !== 'object' || value === null) return false;
  const job = value as Partial<BatchExportJob>;
  return (
    typeof job.id === 'string' &&
    typeof job.createdAt === 'string' &&
    typeof job.canvasName === 'string' &&
    Array.isArray(job.files) &&
    job.files.every(
      (file) =>
        typeof file === 'object' &&
        file !== null &&
        typeof (file as BatchExportFile).filename === 'string' &&
        typeof (file as BatchExportFile).text === 'string',
    )
  );
}

export async function loadBatchExportJob(
  jobId: string,
): Promise<BatchExportJob | null> {
  if (
    typeof chrome === 'undefined' ||
    !chrome.storage?.local ||
    typeof jobId !== 'string' ||
    !jobId
  ) {
    return null;
  }

  const stored = await chrome.storage.local.get(BATCH_EXPORT_JOB_KEY);
  const job = stored[BATCH_EXPORT_JOB_KEY];
  if (!isBatchExportJob(job) || job.id !== jobId) return null;
  return job;
}

export async function clearBatchExportJob(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  await chrome.storage.local.remove(BATCH_EXPORT_JOB_KEY);
}

/**
 * Queries existing permission. Pass `request` only from a user gesture; Chrome
 * requires transient activation for `requestPermission`.
 */
export async function resolveDirectoryWritePermission(
  directory: FileSystemDirectoryHandle,
  request: boolean,
): Promise<PermissionState> {
  if (typeof directory.queryPermission !== 'function') return 'granted';
  let state = await directory.queryPermission(WRITE_PERMISSION);
  if (state === 'granted' || !request) return state;
  if (typeof directory.requestPermission !== 'function') return state;
  state = await directory.requestPermission(WRITE_PERMISSION);
  return state;
}

export function normalizeBatchFileName(raw: string, index: number): string {
  const safe = safeDownloadName(raw) || `note-${index + 1}.md`;
  const extension = /\.txt$/i.test(safe) ? '.txt' : '.md';
  let stem = safe
    .replace(/\.(?:md|txt)$/i, '')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!stem) stem = `note-${index + 1}`;
  if (RESERVED_WINDOWS_NAME.test(stem)) stem = `${stem}-note`;
  // Keep the path component well inside Windows' 255-character limit while
  // retaining as much of the original title as possible.
  if (stem.length > 180) stem = stem.slice(0, 180).trim();
  return `${stem}${extension}`;
}

function nameWithSuffix(filename: string, suffix: number): string {
  const dot = filename.lastIndexOf('.');
  const splitAt = dot > 0 ? dot : filename.length;
  return `${filename.slice(0, splitAt)} (${suffix})${filename.slice(splitAt)}`;
}

function errorName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';
}

async function fileAlreadyExists(
  directory: FileSystemDirectoryHandle,
  filename: string,
): Promise<boolean> {
  try {
    await directory.getFileHandle(filename);
    return true;
  } catch (error) {
    const name = errorName(error);
    if (name === 'NotFoundError') return false;
    // A directory occupying the desired file name also counts as a collision.
    if (name === 'TypeMismatchError') return true;
    throw error;
  }
}

async function uniqueBatchFileName(
  directory: FileSystemDirectoryHandle,
  desired: string,
): Promise<string> {
  let candidate = desired;
  let suffix = 2;
  while (await fileAlreadyExists(directory, candidate)) {
    candidate = nameWithSuffix(desired, suffix);
    suffix += 1;
  }
  return candidate;
}

function fileContents(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

/**
 * Writes every file into the chosen directory. Existing files are never
 * overwritten: the first free "Name (2).md", "Name (3).md", ... is used.
 */
export async function saveBatchFilesToDirectory(
  directory: FileSystemDirectoryHandle,
  files: BatchExportFile[],
  onProgress?: (completed: number, total: number, currentName: string) => void,
): Promise<BatchSaveResult> {
  const saved: string[] = [];
  const failed: BatchSaveFailure[] = [];

  for (const [index, file] of files.entries()) {
    const desired = normalizeBatchFileName(file.filename, index);
    let currentName = desired;
    try {
      currentName = await uniqueBatchFileName(directory, desired);
      const handle = await directory.getFileHandle(currentName, { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(fileContents(file.text));
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => undefined);
        throw error;
      }
      saved.push(currentName);
    } catch (error) {
      failed.push({
        filename: currentName,
        message:
          error instanceof Error && error.message
            ? error.message
            : 'This file could not be saved.',
      });
    }
    onProgress?.(index + 1, files.length, currentName);
  }

  return {
    directoryName: directory.name,
    saved,
    failed,
  };
}

/**
 * Extension pages use the full-tab flow above. Outside the extension (for
 * example the Vite preview) the picker can run in the current page instead.
 */
export async function requestBatchExport(
  files: BatchExportFile[],
  canvasName: string,
): Promise<BatchExportRequestResult> {
  if (files.length === 0) {
    throw new Error('Select at least two elements to download.');
  }

  if (extensionBatchExportAvailable()) {
    await openBatchExportTab(files, canvasName);
    return { mode: 'tab' };
  }

  if (!supportsDirectoryPicker()) {
    throw new Error(
      'Folder downloads are not available in this browser. Use a current version of Chrome or Edge.',
    );
  }

  const directory = await showRememberedDirectoryPicker(BATCH_EXPORT_PICKER_ID);
  const permission = await resolveDirectoryWritePermission(directory, true);
  if (permission !== 'granted') {
    throw new Error('ClipCanvas needs permission to save files in that folder.');
  }

  return {
    mode: 'saved',
    result: await saveBatchFilesToDirectory(directory, files),
  };
}
