import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  exportData,
  getScratchpad,
  getStatus,
  importData,
  listSnippets,
  previewImport,
  type ImportMode,
  type ImportPreviewResult,
  type ScratchpadPolicy,
  type Snippet,
} from './api';
import { PlaceholderModal } from './components/PlaceholderModal';
import { Scratchpad, type ScratchpadHandle } from './components/Scratchpad';
import { SnippetEditor, type SnippetEditorHandle } from './components/SnippetEditor';
import { SnippetList } from './components/SnippetList';
import { extractPlaceholders, substitutePlaceholders, type PlaceholderDef } from './template';

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
}

interface ConfirmPopupProps {
  options: ConfirmOptions;
  trigger: HTMLElement | null;
  onClose: () => void;
}

function ConfirmPopup({ options, trigger, onClose }: ConfirmPopupProps) {
  const titleId = useId();
  const descriptionId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    confirmRef.current?.focus();
    return () => {
      if (trigger && trigger.isConnected) trigger.focus();
    };
  }, [trigger]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busyRef.current) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleConfirm = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await options.onConfirm();
    } catch {
      // Callers surface operation errors in their own section.
    } finally {
      busyRef.current = false;
      setBusy(false);
      onClose();
    }
  };

  return (
    <div className="popup-backdrop">
      <div
        className="confirm-popup"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
      >
        <h2 id={titleId}>{options.title}</h2>
        <p id={descriptionId}>{options.message}</p>
        <div className="confirm-actions">
          <button
            ref={confirmRef}
            type="button"
            className="btn btn-confirm-danger"
            onClick={() => void handleConfirm()}
            disabled={busy}
          >
            {busy ? `${options.confirmLabel}…` : options.confirmLabel}
          </button>
          <button type="button" className="btn btn-text" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function sortSnippets(snippets: Snippet[]): Snippet[] {
  return [...snippets].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.revision !== b.revision) return b.revision - a.revision;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function createClientId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the import file.'));
    reader.readAsText(file);
  });
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

interface ImportModalState {
  fileName: string;
  document: unknown;
  preview: ImportPreviewResult;
  trigger: HTMLElement | null;
}

interface ImportPreviewDialogProps {
  modal: ImportModalState;
  mode: ImportMode;
  scratchpadPolicy: ScratchpadPolicy;
  busy: boolean;
  error: string | null;
  onChangeMode: (mode: ImportMode) => void;
  onChangePolicy: (policy: ScratchpadPolicy) => void;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

function ImportPreviewDialog({
  modal,
  mode,
  scratchpadPolicy,
  busy,
  error,
  onChangeMode,
  onChangePolicy,
  onConfirm,
  onClose,
}: ImportPreviewDialogProps) {
  const titleId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    confirmRef.current?.focus();
    return () => {
      if (modal.trigger && modal.trigger.isConnected) modal.trigger.focus();
    };
  }, [modal.trigger]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [busy, onClose]);

  const { preview } = modal;

  return (
    <div className="popup-backdrop">
      <div
        className="confirm-popup import-preview-popup"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId}>Import Preview: {modal.fileName}</h2>
        <div className="import-preview-controls">
          <label>
            Mode
            <select
              aria-label="Preview import mode"
              className="import-select"
              value={mode}
              disabled={busy}
              onChange={(event) => onChangeMode(event.target.value as ImportMode)}
            >
              <option value="replace">Replace</option>
              <option value="merge">Merge</option>
            </select>
          </label>
          {mode === 'merge' && (
            <label>
              Scratchpad policy
              <select
                aria-label="Preview scratchpad policy"
                className="import-select"
                value={scratchpadPolicy}
                disabled={busy}
                onChange={(event) => onChangePolicy(event.target.value as ScratchpadPolicy)}
              >
                <option value="keep">Keep existing</option>
                <option value="append">Append</option>
                <option value="replace">Replace</option>
              </select>
            </label>
          )}
        </div>

        {mode === 'replace' && (
          <p className="banner banner-warning" role="note">
            Warning: Replace mode will overwrite all existing local snippets and scratchpad.
          </p>
        )}

        {error && (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        )}

        <div className="import-preview-summary">
          <div>Creates: {preview.creates}</div>
          <div>Updates: {preview.updates}</div>
          <div>Skipped: {preview.skipped}</div>
          <div>Conflicts: {preview.conflicts.length}</div>
          <div>Estimated size: {preview.estimatedBytes} bytes</div>
        </div>

        {preview.conflicts.length > 0 && (
          <ul className="import-conflicts-list">
            {preview.conflicts.map((conflict, index) => (
              <li key={`${conflict.id}-${index}`}>
                {conflict.id}: {conflict.reason}
              </li>
            ))}
          </ul>
        )}

        <div className="confirm-actions">
          <button
            ref={confirmRef}
            type="button"
            className={mode === 'replace' ? 'btn btn-confirm-danger' : 'btn btn-primary'}
            onClick={() => void onConfirm()}
            disabled={busy || error !== null}
          >
            {busy ? 'Importing…' : 'Confirm import'}
          </button>
          <button type="button" className="btn btn-text" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectionKey, setSelectionKey] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importMode, setImportMode] = useState<ImportMode>('replace');
  const [scratchpadPolicy, setScratchpadPolicy] = useState<ScratchpadPolicy>('keep');
  const [importModal, setImportModal] = useState<ImportModalState | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{ options: ConfirmOptions; trigger: HTMLElement | null } | null>(
    null,
  );
  const [placeholderState, setPlaceholderState] = useState<{
    templateBody: string;
    placeholders: PlaceholderDef[];
    trigger: HTMLElement | null;
  } | null>(null);

  const scratchpadRef = useRef<ScratchpadHandle>(null);
  const snippetEditorRef = useRef<SnippetEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [status, loadedSnippets] = await Promise.all([getStatus(), listSnippets()]);
        if (cancelled) return;
        if (!status.ok) {
          setStorageWarning(
            status.storageError ??
              'Saved data could not be loaded. Fix or restore the data file, then restart the app.',
          );
        }
        setSnippets(sortSnippets(loadedSnippets));
      } catch (error) {
        if (cancelled) return;
        setPageError(error instanceof Error ? error.message : 'Could not load data.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const mutationsDisabled = storageWarning !== null || importing;
  const selectedSnippet = selectedId ? snippets.find((snippet) => snippet.id === selectedId) ?? null : null;

  const requestConfirm = (options: ConfirmOptions): void => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmState({ options, trigger });
  };

  const requestInsertToScratchpad = (templateBody: string): void => {
    if (mutationsDisabled || loading) return;
    const placeholders = extractPlaceholders(templateBody);
    if (placeholders.length === 0) {
      scratchpadRef.current?.insertText(substitutePlaceholders(templateBody, new Map()));
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPlaceholderState({ templateBody, placeholders, trigger });
  };

  const handleQuickInsert = (): void => {
    if (mutationsDisabled || loading) return;
    if (!selectedSnippet) {
      setPageNotice('Select a snippet first.');
      return;
    }
    requestInsertToScratchpad(selectedSnippet.body);
  };

  const refreshSnippets = async (): Promise<void> => {
    try {
      const loaded = await listSnippets();
      setSnippets(sortSnippets(loaded));
    } catch {
      // Keep the current list when the refresh fails.
    }
  };

  const handleNew = (): void => {
    if (mutationsDisabled) return;
    const id = createClientId();
    setNewId(id);
    setSelectedId(null);
    setSelectionKey(`new-${id}`);
    setPageError(null);
    setPageNotice(null);
  };

  const handleSelect = (id: string): void => {
    if (importing) return;
    setSelectedId(id);
    setSelectionKey(`edit-${id}`);
    setPageError(null);
    setPageNotice(null);
  };

  const handleSaved = (snippet: Snippet): void => {
    setSnippets((current) => sortSnippets([...current.filter((entry) => entry.id !== snippet.id), snippet]));
    setSelectedId(snippet.id);
  };

  const handleDeleted = (id: string): void => {
    setSnippets((current) => current.filter((entry) => entry.id !== id));
    setSelectedId(null);
    setSelectionKey(null);
  };

  const handleMissing = (): void => {
    void refreshSnippets();
  };

  const handleExport = async (): Promise<void> => {
    if (mutationsDisabled || exporting || loading) return;
    setExporting(true);
    setPageError(null);
    setPageNotice(null);
    try {
      await snippetEditorRef.current?.quiesce();
      await scratchpadRef.current?.flush();
      const document = await exportData();
      downloadBlob(
        new Blob([JSON.stringify(document, null, 2)], { type: 'application/json;charset=utf-8' }),
        'snippets-export.json',
      );
      setPageNotice('Exported.');
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || mutationsDisabled || loading) return;
    if (file.size > 5 * 1024 * 1024) {
      setPageError('Import file must be 5 MB or smaller.');
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPageError(null);
    setPageNotice(null);
    setPreviewError(null);
    setImporting(true);
    try {
      const text = await readFileText(file);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('Import file is not valid JSON.');
      }
      const preview = await previewImport(parsed, {
        mode: importMode,
        scratchpadPolicy: importMode === 'merge' ? scratchpadPolicy : undefined,
      });
      setImportModal({ fileName: file.name, document: parsed, preview, trigger });
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Import preview failed.');
    } finally {
      setImporting(false);
    }
  };

  const recomputePreview = async (nextMode: ImportMode, nextPolicy: ScratchpadPolicy): Promise<void> => {
    if (!importModal) return;
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const preview = await previewImport(importModal.document, {
        mode: nextMode,
        scratchpadPolicy: nextMode === 'merge' ? nextPolicy : undefined,
      });
      setImportModal((current) => (current ? { ...current, preview } : null));
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : 'Import preview failed.');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleConfirmImport = async (): Promise<void> => {
    if (!importModal || previewBusy) return;
    const docToImport = importModal.document;
    setPreviewBusy(true);
    setImporting(true);
    setPageError(null);
    setPageNotice(null);
    try {
      await snippetEditorRef.current?.quiesce();
      await scratchpadRef.current?.flush();
      await importData(docToImport, {
        mode: importMode,
        scratchpadPolicy: importMode === 'merge' ? scratchpadPolicy : undefined,
      });
      const [loadedSnippets, loadedScratchpad] = await Promise.all([listSnippets(), getScratchpad()]);
      setSnippets(sortSnippets(loadedSnippets));
      setSelectedId(null);
      setSelectionKey(null);
      scratchpadRef.current?.reset(loadedScratchpad);
      setImportModal(null);
      setPageNotice('Imported.');
    } catch (error) {
      setImportModal(null);
      setPageError(error instanceof Error ? error.message : 'Import failed.');
    } finally {
      setPreviewBusy(false);
      setImporting(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-title">
          <h1>Markdown Snippets &amp; Scratchpad</h1>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleExport()}
            disabled={mutationsDisabled || exporting || loading}
          >
            {exporting ? 'Exporting…' : 'Export'}
          </button>
          <select
            aria-label="Import mode"
            className="import-select"
            value={importMode}
            disabled={mutationsDisabled || importing || loading}
            onChange={(event) => setImportMode(event.target.value as ImportMode)}
          >
            <option value="replace">Replace</option>
            <option value="merge">Merge</option>
          </select>
          {importMode === 'merge' && (
            <select
              aria-label="Scratchpad policy"
              className="import-select"
              value={scratchpadPolicy}
              disabled={mutationsDisabled || importing || loading}
              onChange={(event) => setScratchpadPolicy(event.target.value as ScratchpadPolicy)}
            >
              <option value="keep">Keep existing</option>
              <option value="append">Append</option>
              <option value="replace">Replace</option>
            </select>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => fileInputRef.current?.click()}
            disabled={mutationsDisabled || importing || loading}
          >
            {importing ? 'Importing…' : 'Import'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            onChange={(event) => void handleImportFile(event)}
            className="visually-hidden"
            aria-label="Import JSON file"
            tabIndex={-1}
            disabled={mutationsDisabled || importing || loading}
          />
        </div>
      </header>

      {storageWarning && (
        <div className="banner banner-warning" role="alert">
          {storageWarning}
        </div>
      )}
      {pageError && (
        <div className="banner banner-error" role="alert">
          {pageError}
        </div>
      )}
      {pageNotice && (
        <div className="banner banner-success" role="status">
          {pageNotice}
        </div>
      )}

      <main className="workspace">
        <aside className="panel snippets-panel">
          <SnippetList
            snippets={snippets}
            selectedId={selectedId}
            onSelect={handleSelect}
            onNew={handleNew}
            newDisabled={mutationsDisabled || loading}
          />
        </aside>
        <section className="panel editor-panel" aria-label="Snippet editor">
          {loading ? (
            <div className="empty-state">
              <p className="empty-title">Loading…</p>
            </div>
          ) : selectionKey ? (
            <SnippetEditor
              key={selectionKey}
              ref={snippetEditorRef}
              snippet={selectedSnippet}
              draftId={newId}
              disabled={mutationsDisabled}
              onSaved={handleSaved}
              onDeleted={handleDeleted}
              onMissing={handleMissing}
              onRequestConfirm={requestConfirm}
              onInsertToScratchpad={requestInsertToScratchpad}
            />
          ) : (
            <div className="empty-state">
              <p className="empty-title">No snippet selected</p>
              <p className="empty-copy">Choose a snippet from the list or create a new one.</p>
            </div>
          )}
        </section>
      </main>

      <section className="panel scratchpad-panel">
        <Scratchpad
          ref={scratchpadRef}
          disabled={mutationsDisabled}
          onRequestConfirm={requestConfirm}
          onQuickInsert={handleQuickInsert}
        />
      </section>

      {importModal && (
        <ImportPreviewDialog
          modal={importModal}
          mode={importMode}
          scratchpadPolicy={scratchpadPolicy}
          busy={previewBusy}
          error={previewError}
          onChangeMode={(nextMode) => {
            setImportMode(nextMode);
            void recomputePreview(nextMode, scratchpadPolicy);
          }}
          onChangePolicy={(nextPolicy) => {
            setScratchpadPolicy(nextPolicy);
            void recomputePreview(importMode, nextPolicy);
          }}
          onConfirm={handleConfirmImport}
          onClose={() => {
            if (!previewBusy) {
              setImportModal(null);
              setPreviewError(null);
            }
          }}
        />
      )}

      {confirmState && (
        <ConfirmPopup options={confirmState.options} trigger={confirmState.trigger} onClose={() => setConfirmState(null)} />
      )}

      {placeholderState && (
        <PlaceholderModal
          placeholders={placeholderState.placeholders}
          trigger={placeholderState.trigger}
          onSubmit={(values) => {
            const substituted = substitutePlaceholders(placeholderState.templateBody, values);
            setPlaceholderState(null);
            scratchpadRef.current?.insertText(substituted);
          }}
          onClose={() => setPlaceholderState(null)}
        />
      )}
    </div>
  );
}
