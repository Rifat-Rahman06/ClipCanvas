import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, FolderOpen, Loader2 } from 'lucide-react';
import { Brand } from '../components/Brand';
import { Button } from '../components/Button';
import {
  BATCH_EXPORT_PICKER_ID,
  batchExportErrorMessage,
  clearBatchExportJob,
  isBatchExportAbort,
  loadBatchExportJob,
  resolveDirectoryWritePermission,
  saveBatchFilesToDirectory,
  supportsDirectoryPicker,
  type BatchExportJob,
  type BatchSaveResult,
} from '../services/import-export/batchDownload';
import { showRememberedDirectoryPicker } from '../services/import-export/pickerLocation';

interface BatchExportViewProps {
  jobId: string;
}

type Phase =
  | 'loading'
  | 'ready'
  | 'picking'
  | 'permission'
  | 'writing'
  | 'done'
  | 'error'
  | 'unsupported';

function closeCurrentTab(): void {
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.tabs?.getCurrent === 'function' &&
    typeof chrome.tabs?.remove === 'function'
  ) {
    void chrome.tabs
      .getCurrent()
      .then((tab) => {
        if (tab?.id !== undefined) void chrome.tabs.remove(tab.id);
      })
      .catch(() => window.close());
    return;
  }
  window.close();
}

/**
 * Folder-based export runs in a full extension tab. Chrome's directory picker
 * requires a user gesture in the document that calls it and is unreliable in
 * the side panel, so the tab asks for the folder and writes every Markdown file
 * without any further Save As dialogs.
 */
export function BatchExportView({ jobId }: BatchExportViewProps) {
  const [job, setJob] = useState<BatchExportJob | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState({
    completed: 0,
    total: 0,
    currentName: '',
  });
  const [result, setResult] = useState<BatchSaveResult | null>(null);
  const directoryRef = useRef<FileSystemDirectoryHandle | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadBatchExportJob(jobId)
      .then((loaded) => {
        if (cancelled) return;
        if (!loaded) {
          setPhase('error');
          setMessage(
            'This export has expired or is no longer available. Select the elements again and start a new download.',
          );
          return;
        }
        setJob(loaded);
        setProgress({ completed: 0, total: loaded.files.length, currentName: '' });
        setPhase(supportsDirectoryPicker() ? 'ready' : 'unsupported');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPhase('error');
        setMessage(batchExportErrorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  const saveToDirectory = useCallback(
    async (directory: FileSystemDirectoryHandle) => {
      if (!job) return;
      setPhase('writing');
      setMessage('');
      setResult(null);
      setProgress({ completed: 0, total: job.files.length, currentName: '' });
      try {
        const saved = await saveBatchFilesToDirectory(
          directory,
          job.files,
          (completed, total, currentName) => {
            setProgress({ completed, total, currentName });
          },
        );
        setResult(saved);
        setPhase('done');
        if (saved.saved.length > 0) {
          await clearBatchExportJob().catch(() => undefined);
        }
        if (saved.saved.length === 0 && saved.failed.length > 0) {
          setMessage(saved.failed[0].message);
        }
      } catch (error) {
        setPhase('error');
        setMessage(batchExportErrorMessage(error));
      }
    },
    [job],
  );

  const chooseFolder = useCallback(async () => {
    if (!job) return;
    setMessage('');
    directoryRef.current = null;
    setPhase('picking');
    try {
      const directory = await showRememberedDirectoryPicker(
        BATCH_EXPORT_PICKER_ID,
      );
      directoryRef.current = directory;
      const permission = await resolveDirectoryWritePermission(directory, false);
      if (permission !== 'granted') {
        setPhase('permission');
        return;
      }
      await saveToDirectory(directory);
    } catch (error) {
      if (isBatchExportAbort(error)) {
        setPhase('ready');
        setMessage('No folder was selected. Choose a folder to save the selected elements.');
        return;
      }
      setPhase('error');
      setMessage(batchExportErrorMessage(error));
    }
  }, [job, saveToDirectory]);

  const grantPermission = useCallback(async () => {
    const directory = directoryRef.current;
    if (!directory) {
      setPhase('ready');
      return;
    }
    setMessage('');
    setPhase('picking');
    try {
      const permission = await resolveDirectoryWritePermission(directory, true);
      if (permission !== 'granted') {
        setPhase('permission');
        setMessage(
          'Permission to write in that folder was not granted. Choose the folder again to retry.',
        );
        return;
      }
      await saveToDirectory(directory);
    } catch (error) {
      setPhase('error');
      setMessage(batchExportErrorMessage(error));
    }
  }, [saveToDirectory]);

  useEffect(() => {
    if (phase !== 'done' || !result || result.failed.length > 0) return;
    const timer = window.setTimeout(closeCurrentTab, 2200);
    return () => window.clearTimeout(timer);
  }, [phase, result]);

  const total = job?.files.length ?? 0;
  const savedCount = result?.saved.length ?? 0;
  const failed = result?.failed ?? [];
  const allSaved = phase === 'done' && failed.length === 0 && savedCount > 0;
  const plainTextExport = Boolean(
    job?.files.length &&
      job.files.every((file) => file.filename.toLowerCase().endsWith('.txt')),
  );
  const fileKindLabel = plainTextExport ? 'plain-text' : 'Markdown';

  return (
    <main className="batch-export-screen">
      <Brand />
      <section className="batch-export-card" aria-live="polite">
        <div
          className={`batch-export-icon${allSaved ? ' is-success' : ''}${
            phase === 'error' || phase === 'unsupported' ? ' is-error' : ''
          }`}
        >
          {phase === 'loading' ||
          phase === 'picking' ||
          phase === 'writing' ||
          phase === 'permission' ? (
            <Loader2 className="spin" size={22} aria-hidden="true" />
          ) : allSaved ? (
            <CheckCircle2 size={24} aria-hidden="true" />
          ) : phase === 'error' || phase === 'unsupported' ? (
            <AlertCircle size={24} aria-hidden="true" />
          ) : (
            <FolderOpen size={24} aria-hidden="true" />
          )}
        </div>

        <h1>
          {phase === 'done'
            ? 'Export complete'
            : phase === 'error'
              ? 'Batch export failed'
              : phase === 'unsupported'
                ? 'Folder export is unavailable'
                : 'Save selected elements'}
        </h1>

        {phase === 'loading' ? (
          <p className="batch-export-copy">Preparing the selected elements…</p>
        ) : null}

        {phase === 'ready' ? (
          <>
            <p className="batch-export-copy">
              Save {total} {total === 1 ? 'element' : 'elements'} as individual{' '}
              {fileKindLabel} files. You will choose the destination folder once.
            </p>
            {message ? <p className="batch-export-note">{message}</p> : null}
            <Button
              variant="primary"
              icon={<FolderOpen size={15} />}
              autoFocus
              onClick={() => void chooseFolder()}
            >
              Choose folder
            </Button>
          </>
        ) : null}

        {phase === 'picking' ? (
          <p className="batch-export-copy">Waiting for a folder to be selected…</p>
        ) : null}

        {phase === 'permission' ? (
          <>
            <p className="batch-export-copy">
              Chrome needs permission to write files in the selected folder.
            </p>
            {message ? <p className="batch-export-note">{message}</p> : null}
            <div className="batch-export-actions">
              <Button
                variant="primary"
                icon={<FolderOpen size={15} />}
                onClick={() => void grantPermission()}
              >
                Grant access
              </Button>
              <Button variant="ghost" onClick={() => void chooseFolder()}>
                Choose a different folder
              </Button>
            </div>
          </>
        ) : null}

        {phase === 'writing' ? (
          <>
            <p className="batch-export-copy">
              Saving {progress.completed} of {progress.total} files…
            </p>
            <div
              className="batch-export-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.completed}
            >
              <span
                style={{
                  width: `${
                    progress.total > 0
                      ? Math.round((progress.completed / progress.total) * 100)
                      : 0
                  }%`,
                }}
              />
            </div>
            {progress.currentName ? (
              <p className="batch-export-current">{progress.currentName}</p>
            ) : null}
          </>
        ) : null}

        {phase === 'done' && result ? (
          <>
            <p className="batch-export-copy">
              Saved {savedCount} of {total} {total === 1 ? 'element' : 'elements'} to{' '}
              <strong>{result.directoryName}</strong>.
            </p>
            {failed.length > 0 ? (
              <div className="batch-export-note is-error">
                <strong>
                  {failed.length} {failed.length === 1 ? 'file was' : 'files were'} not saved.
                </strong>
                <ul>
                  {failed.map((failure) => (
                    <li key={`${failure.filename}-${failure.message}`}>
                      {failure.filename}: {failure.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="batch-export-files" aria-label="Saved files">
              {result.saved.map((filename) => (
                <span key={filename}>{filename}</span>
              ))}
            </div>
            <div className="batch-export-actions">
              {allSaved ? (
                <Button variant="primary" onClick={closeCurrentTab}>
                  Close tab
                </Button>
              ) : (
                <Button variant="ghost" onClick={closeCurrentTab}>
                  Close
                </Button>
              )}
            </div>
          </>
        ) : null}

        {phase === 'error' || phase === 'unsupported' ? (
          <>
            <p className="batch-export-copy">
              {message ||
                'This browser cannot save a batch of files through a folder picker.'}
            </p>
            <div className="batch-export-actions">
              {job && supportsDirectoryPicker() ? (
                <Button variant="primary" onClick={() => void chooseFolder()}>
                  Try again
                </Button>
              ) : null}
              <Button variant="ghost" onClick={closeCurrentTab}>
                Close
              </Button>
            </div>
          </>
        ) : null}
      </section>
    </main>
  );
}
