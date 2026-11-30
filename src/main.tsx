import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/literata/wght.css';
import '@fontsource-variable/source-serif-4/wght.css';
import '@fontsource/nunito/latin-400.css';
import '@fontsource/nunito/latin-700.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/editor.css';
import './styles/canvas.css';
import './styles/views.css';
import './styles/dialogs.css';
import './styles/toast.css';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BatchExportView } from './views/BatchExportView';
import { applyTheme, readStoredTheme } from './lib/theme';
import { BATCH_EXPORT_QUERY_PARAM } from './services/import-export/batchDownload';
import { NotebookProvider } from './state/NotebookContext';
import { ToastProvider } from './state/ToastContext';

const container = document.getElementById('root');

if (!container) {
  throw new Error('ClipCanvas could not find its root element.');
}

applyTheme(readStoredTheme());

const batchExportJobId = new URLSearchParams(window.location.search).get(
  BATCH_EXPORT_QUERY_PARAM,
);

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      {batchExportJobId ? (
        <BatchExportView jobId={batchExportJobId} />
      ) : (
        <ToastProvider>
          <NotebookProvider>
            <App />
          </NotebookProvider>
        </ToastProvider>
      )}
    </ErrorBoundary>
  </StrictMode>,
);
