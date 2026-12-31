import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { getScratchpad, updateScratchpad } from '../api';
import { renderMarkdown } from '../markdown';
import type { ConfirmOptions } from '../App';

export interface ScratchpadHandle {
  flush: () => Promise<void>;
  quiesce: () => Promise<void>;
  reset: (content: string) => void;
}

interface ScratchpadProps {
  disabled?: boolean;
  onRequestConfirm: (options: ConfirmOptions) => void;
}

type SaveStatus = 'saved' | 'saving' | 'error';

const DEBOUNCE_MS = 400;

export const Scratchpad = forwardRef<ScratchpadHandle, ScratchpadProps>(function Scratchpad(
  { disabled = false, onRequestConfirm },
  ref,
) {
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<SaveStatus>('saved');

  const contentRef = useRef('');
  const savedRef = useRef('');
  const statusRef = useRef<SaveStatus>('saved');
  const disabledRef = useRef(disabled);
  const inputSeqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<string | null>(null);
  const drainPromiseRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);

  disabledRef.current = disabled;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const setStatusBoth = (next: SaveStatus): void => {
    statusRef.current = next;
    if (mountedRef.current) setStatus(next);
  };

  const startDrain = (): Promise<void> => {
    if (drainPromiseRef.current) return drainPromiseRef.current;
    const run = (async () => {
      while (pendingRef.current !== null) {
        const value = pendingRef.current;
        pendingRef.current = null;
        setStatusBoth('saving');
        try {
          await updateScratchpad(value);
          savedRef.current = value;
          if (pendingRef.current === null && contentRef.current === value) {
            setStatusBoth('saved');
          }
        } catch {
          pendingRef.current = null;
          setStatusBoth('error');
          return;
        }
      }
    })();
    drainPromiseRef.current = run;
    void run.finally(() => {
      if (drainPromiseRef.current === run) drainPromiseRef.current = null;
    });
    return run;
  };

  const enqueue = (value: string): Promise<void> => {
    pendingRef.current = value;
    return startDrain();
  };

  const scheduleSave = (value: string): void => {
    inputSeqRef.current += 1;
    contentRef.current = value;
    setContent(value);
    setLoadError(null);
    if (timerRef.current) clearTimeout(timerRef.current);
    setStatusBoth('saving');
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (contentRef.current === savedRef.current && pendingRef.current === null && !drainPromiseRef.current) {
        setStatusBoth('saved');
        return;
      }
      pendingRef.current = contentRef.current;
      void startDrain();
    }, DEBOUNCE_MS);
  };

  const flush = async (): Promise<void> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (contentRef.current !== savedRef.current || pendingRef.current !== null) {
      pendingRef.current = contentRef.current;
      startDrain();
    }
    if (drainPromiseRef.current) {
      await drainPromiseRef.current;
    }
    if (pendingRef.current !== null) {
      await startDrain();
    }
    if (statusRef.current === 'error') {
      throw new Error('Scratchpad save failed.');
    }
    if (!drainPromiseRef.current && contentRef.current === savedRef.current) {
      setStatusBoth('saved');
    }
  };

  const quiesce = async (): Promise<void> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    if (drainPromiseRef.current) {
      try {
        await drainPromiseRef.current;
      } catch {
        // The caller discards pending work before importing new data.
      }
    }
    pendingRef.current = null;
  };

  const reset = (nextContent: string): void => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    inputSeqRef.current += 1;
    contentRef.current = nextContent;
    savedRef.current = nextContent;
    setContent(nextContent);
    setLoading(false);
    setLoadError(null);
    setStatusBoth('saved');
  };

  useImperativeHandle(ref, () => ({ flush, quiesce, reset }));

  useEffect(() => {
    let cancelled = false;
    const sequenceAtStart = inputSeqRef.current;
    getScratchpad()
      .then((loaded) => {
        if (cancelled) return;
        if (inputSeqRef.current !== sequenceAtStart) return;
        contentRef.current = loaded;
        savedRef.current = loaded;
        setContent(loaded);
        setLoading(false);
        setStatusBoth('saved');
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
        setLoadError('Could not load the scratchpad.');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const flushOnHide = (): void => {
      if (disabledRef.current) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (contentRef.current === savedRef.current) return;
      const body = JSON.stringify({ content: contentRef.current });
      try {
        void fetch('/api/scratchpad', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        }).catch(() => undefined);
      } catch {
        // Keep the editor usable if keepalive fetch is unavailable.
      }
    };
    const handleVisibility = (): void => {
      if (document.visibilityState === 'hidden') flushOnHide();
    };
    window.addEventListener('pagehide', flushOnHide);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const handleChange = (value: string): void => {
    if (disabled || loading) return;
    scheduleSave(value);
  };

  const retrySave = (): void => {
    if (disabled) return;
    setStatusBoth('saving');
    pendingRef.current = contentRef.current;
    void startDrain();
  };

  const requestClear = (): void => {
    if (disabled || loading) return;
    onRequestConfirm({
      title: 'Clear scratchpad?',
      message: 'This removes all text from the scratchpad. This cannot be undone.',
      confirmLabel: 'Clear scratchpad',
      onConfirm: async () => {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        inputSeqRef.current += 1;
        contentRef.current = '';
        setContent('');
        setStatusBoth('saving');
        await enqueue('');
      },
    });
  };

  const handleDownload = async (): Promise<void> => {
    if (disabled || loading) return;
    try {
      await flush();
    } catch {
      // Download always uses the exact current editor text.
    }
    const blob = new Blob([contentRef.current], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'scratchpad.md';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <section className="scratchpad" aria-label="Scratchpad">
      <div className="section-header">
        <h2>Scratchpad</h2>
        <div className="scratchpad-status" role="status">
          {loading ? (
            <span>Loading…</span>
          ) : status === 'saving' ? (
            <span>Saving…</span>
          ) : status === 'error' ? (
            <>
              <span className="status-error">Not saved</span>
              <button type="button" className="btn btn-text" onClick={retrySave} disabled={disabled}>
                Retry
              </button>
            </>
          ) : (
            <span>Saved</span>
          )}
        </div>
      </div>

      {loadError && (
        <p className="form-error" role="alert">
          {loadError}
        </p>
      )}

      <div className="scratchpad-grid">
        <label className="form-field scratchpad-editor-field">
          <span className="field-label">Markdown</span>
          <textarea
            value={content}
            onChange={(event) => handleChange(event.target.value)}
            disabled={disabled || loading}
            placeholder="Start writing…"
            rows={12}
            aria-label="Scratchpad"
          />
        </label>
        <section className="preview-section" aria-label="Scratchpad preview">
          <h3>Preview</h3>
          <div className="markdown-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }} />
        </section>
      </div>

      <div className="scratchpad-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void handleDownload()}
          disabled={disabled || loading}
        >
          Download .md
        </button>
        <button
          type="button"
          className="btn btn-text btn-text-danger"
          onClick={requestClear}
          disabled={disabled || loading}
        >
          Clear
        </button>
      </div>
    </section>
  );
});
