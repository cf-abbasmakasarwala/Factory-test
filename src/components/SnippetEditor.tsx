import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, createSnippet, deleteSnippet, updateSnippet, type Snippet } from '../api';
import { renderMarkdown } from '../markdown';
import type { ConfirmOptions } from '../App';

export interface SnippetEditorHandle {
  quiesce: () => Promise<void>;
}

interface SnippetEditorProps {
  snippet: Snippet | null;
  draftId: string;
  disabled?: boolean;
  onSaved: (snippet: Snippet, created: boolean) => void;
  onDeleted: (id: string) => void;
  onMissing: (id: string) => void;
  onRequestConfirm: (options: ConfirmOptions) => void;
  onInsertToScratchpad: (body: string) => void;
}

type BusyState = 'saving' | 'deleting' | 'pinning' | 'copying' | null;

const PREVIEW_DEBOUNCE_MS = 150;

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (value === debounced) return;
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, debounced, delayMs]);
  return debounced;
}

interface FieldErrors {
  title?: string;
  body?: string;
  tags?: string;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function parseTags(value: string): { tags: string[]; error?: string } {
  const raw = value.split(',').map((entry) => entry.trim());
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of raw) {
    if (entry.length === 0) continue;
    if (codePointLength(entry) > 50) {
      return { tags: [], error: 'Each tag must be at most 50 characters.' };
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(entry);
  }
  if (tags.length > 20) {
    return { tags: [], error: 'Use at most 20 tags.' };
  }
  return { tags };
}

export const SnippetEditor = forwardRef<SnippetEditorHandle, SnippetEditorProps>(function SnippetEditor(
  { snippet, draftId, disabled = false, onSaved, onDeleted, onMissing, onRequestConfirm, onInsertToScratchpad },
  ref,
) {
  const [currentId, setCurrentId] = useState<string | null>(snippet?.id ?? null);
  const [title, setTitle] = useState(snippet?.title ?? '');
  const [body, setBody] = useState(snippet?.body ?? '');
  const [tagsText, setTagsText] = useState(snippet?.tags.join(', ') ?? '');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyState>(null);

  const busyRef = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const titleId = useId();
  const bodyId = useId();
  const tagsId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      quiesce: async () => {
        if (inFlightRef.current) {
          try {
            await inFlightRef.current;
          } catch {
            // The operation reports its own error in the editor.
          }
        }
      },
    }),
    [],
  );

  const isBusy = busy !== null;

  const handleFailure = (failure: unknown, fallback: string): void => {
    if (failure instanceof ApiError) {
      if (failure.fields) setFieldErrors(failure.fields);
      setError(failure.message);
      if (failure.status === 404 && currentId) onMissing(currentId);
      return;
    }
    if (failure instanceof Error && failure.message) {
      setError(failure.message);
      return;
    }
    setError(fallback);
  };

  const startOperation = async (label: BusyState, operation: () => Promise<void>): Promise<void> => {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    setBusy(label);
    setFieldErrors({});
    setError(null);
    setNotice(null);
    const run = (async () => {
      try {
        await operation();
      } catch (failure) {
        handleFailure(failure, 'Something went wrong.');
      } finally {
        busyRef.current = false;
        inFlightRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    })();
    inFlightRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  };

  const validateForm = (): { title: string; body: string; tags: string[] } | null => {
    const errors: FieldErrors = {};
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) errors.title = 'Title is required.';
    else if (codePointLength(trimmedTitle) > 200) errors.title = 'Title must be at most 200 characters.';

    if (body.trim().length === 0) errors.body = 'Body is required.';
    else if (codePointLength(body) > 100000) errors.body = 'Body must be at most 100,000 characters.';

    const parsed = parseTags(tagsText);
    if (parsed.error) errors.tags = parsed.error;

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setError(null);
      setNotice(null);
      return null;
    }
    return { title: trimmedTitle, body, tags: parsed.tags };
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busyRef.current || disabled) return;
    const validated = validateForm();
    if (!validated) return;
    await startOperation('saving', async () => {
      if (currentId) {
        const updated = await updateSnippet(currentId, {
          title: validated.title,
          body: validated.body,
          tags: validated.tags,
        });
        setTitle(updated.title);
        setBody(updated.body);
        setTagsText(updated.tags.join(', '));
        onSaved(updated, false);
      } else {
        const created = await createSnippet({
          id: draftId,
          title: validated.title,
          body: validated.body,
          tags: validated.tags,
        });
        setCurrentId(created.id);
        setTitle(created.title);
        setBody(created.body);
        setTagsText(created.tags.join(', '));
        onSaved(created, true);
      }
      setNotice('Saved');
    });
  };

  const handleCopy = async (): Promise<void> => {
    await startOperation('copying', async () => {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Could not copy to clipboard.');
      }
      try {
        await navigator.clipboard.writeText(body);
      } catch {
        throw new Error('Could not copy to clipboard.');
      }
      setNotice('Copied');
    });
  };

  const handlePin = async (): Promise<void> => {
    if (!currentId) return;
    const targetPinned = !(snippet?.pinned ?? false);
    await startOperation('pinning', async () => {
      const updated = await updateSnippet(currentId, { pinned: targetPinned });
      onSaved(updated, false);
      setNotice(updated.pinned ? 'Pinned' : 'Unpinned');
    });
  };

  const handleDelete = (): void => {
    if (!currentId || busyRef.current || disabled) return;
    const idToDelete = currentId;
    const label = title.trim() || 'this snippet';
    onRequestConfirm({
      title: 'Delete snippet?',
      message: `Delete "${label}"? This cannot be undone.`,
      confirmLabel: 'Delete snippet',
      onConfirm: async () => {
        await startOperation('deleting', async () => {
          await deleteSnippet(idToDelete);
          onDeleted(idToDelete);
        });
      },
    });
  };

  const previewBody = useDebouncedValue(body, PREVIEW_DEBOUNCE_MS);
  const previewHtml = useMemo(() => renderMarkdown(previewBody), [previewBody]);

  return (
    <form className="snippet-editor" onSubmit={(event) => void handleSave(event)} noValidate>
      <div className="section-header">
        <h2>{currentId ? 'Edit snippet' : 'New snippet'}</h2>
      </div>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="form-notice" role="status">
          {notice}
        </p>
      )}

      <div className="form-field">
        <label className="field-label" htmlFor={titleId}>
          Title
        </label>
        <input
          id={titleId}
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          disabled={isBusy || disabled}
          aria-invalid={fieldErrors.title ? 'true' : undefined}
          aria-describedby={fieldErrors.title ? `${titleId}-error` : undefined}
        />
        {fieldErrors.title && (
          <span className="field-error" id={`${titleId}-error`} role="alert">
            {fieldErrors.title}
          </span>
        )}
      </div>

      <div className="form-field">
        <label className="field-label" htmlFor={tagsId}>
          Tags (optional, comma separated)
        </label>
        <input
          id={tagsId}
          type="text"
          value={tagsText}
          onChange={(event) => setTagsText(event.target.value)}
          disabled={isBusy || disabled}
          aria-invalid={fieldErrors.tags ? 'true' : undefined}
          aria-describedby={fieldErrors.tags ? `${tagsId}-error` : undefined}
        />
        {fieldErrors.tags && (
          <span className="field-error" id={`${tagsId}-error`} role="alert">
            {fieldErrors.tags}
          </span>
        )}
      </div>

      <div className="form-field">
        <label className="field-label" htmlFor={bodyId}>
          Markdown body
        </label>
        <textarea
          id={bodyId}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          rows={12}
          disabled={isBusy || disabled}
          aria-invalid={fieldErrors.body ? 'true' : undefined}
          aria-describedby={fieldErrors.body ? `${bodyId}-error` : undefined}
        />
        {fieldErrors.body && (
          <span className="field-error" id={`${bodyId}-error`} role="alert">
            {fieldErrors.body}
          </span>
        )}
      </div>

      <div className="editor-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onInsertToScratchpad(body)}
          disabled={isBusy || disabled}
        >
          Insert into Scratchpad
        </button>
        <button type="button" className="btn btn-text" onClick={() => void handleCopy()} disabled={isBusy || disabled}>
          {busy === 'copying' ? 'Copying…' : 'Copy'}
        </button>
        {currentId && (
          <button type="button" className="btn btn-text" onClick={() => void handlePin()} disabled={isBusy || disabled}>
            {busy === 'pinning' ? 'Saving…' : snippet?.pinned ? 'Unpin' : 'Pin'}
          </button>
        )}
        {currentId && (
          <button
            type="button"
            className="btn btn-text btn-text-danger"
            onClick={handleDelete}
            disabled={isBusy || disabled}
          >
            {busy === 'deleting' ? 'Deleting…' : 'Delete'}
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={isBusy || disabled}>
          {busy === 'saving' ? 'Saving…' : 'Save'}
        </button>
      </div>

      <section className="preview-section" aria-label="Markdown preview">
        <h3>Preview</h3>
        <div className="markdown-preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />
      </section>
    </form>
  );
});
