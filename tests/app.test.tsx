import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import type { Snippet } from '../src/api';

const originalFetch = globalThis.fetch;

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';

interface Call {
  method: string;
  url: string;
  body: any;
  headers: Headers;
  keepalive: boolean;
}

interface FailureResult {
  status: number;
  body: unknown;
}

interface FakeApi {
  fetchMock: ReturnType<typeof vi.fn>;
  calls: Call[];
  snippets: Snippet[];
  getScratchpad: () => string;
  setFailure: (handler: ((method: string, url: string) => FailureResult | null) | null) => void;
  holdNext: (method: string, url: string) => { release: () => void };
}

function makeSnippet(overrides: Partial<Snippet> = {}): Snippet {
  return {
    id: overrides.id ?? ID1,
    title: overrides.title ?? 'Alpha',
    body: overrides.body ?? '# Alpha\n\nBody text',
    tags: overrides.tags ?? ['one'],
    pinned: overrides.pinned ?? false,
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T01:00:00.000Z',
    revision: overrides.revision ?? 1,
  };
}

function sortSnippets(snippets: Snippet[]): Snippet[] {
  return [...snippets].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.revision !== b.revision) return b.revision - a.revision;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFakeApi(
  initial: { snippets?: Snippet[]; scratchpad?: string; degraded?: boolean } = {},
): FakeApi {
  let snippets = (initial.snippets ?? []).map((snippet) => ({ ...snippet, tags: [...snippet.tags] }));
  let scratchpad = initial.scratchpad ?? '';
  let nextRevision = snippets.reduce((max, snippet) => Math.max(max, snippet.revision), 0) + 1;
  const calls: Call[] = [];
  let failure: ((method: string, url: string) => FailureResult | null) | null = null;
  let hold: { method: string; url: string; promise: Promise<void>; release: () => void; hit: boolean } | null = null;
  const degraded = initial.degraded ?? false;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers as HeadersInit);
    let body: any = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({
      method,
      url,
      body,
      headers,
      keepalive: Boolean(init && 'keepalive' in init ? init.keepalive : false),
    });

    if (hold && !hold.hit && hold.method === method && hold.url === url) {
      hold.hit = true;
      const current = hold;
      hold = null;
      await current.promise;
    }

    const override = failure?.(method, url);
    if (override) return response(override.body, override.status);

    if (degraded && method !== 'GET') {
      return response(
        {
          error:
            'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.',
        },
        503,
      );
    }
    if (degraded && url === '/api/export') {
      return response({ error: 'Saved data is read-only.' }, 503);
    }

    if (url === '/api/status') {
      if (degraded) {
        return response({
          ok: false,
          storageError:
            'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.',
        });
      }
      return response({ ok: true });
    }

    if (url === '/api/snippets' && method === 'GET') {
      return response({ snippets: sortSnippets(snippets) });
    }

    if (url === '/api/snippets' && method === 'POST') {
      const existing = snippets.find((snippet) => snippet.id === body.id);
      if (existing) return response({ snippet: existing }, 200);
      const now = new Date().toISOString();
      const created: Snippet = {
        id: body.id,
        title: String(body.title).trim(),
        body: body.body,
        tags: Array.isArray(body.tags) ? body.tags : [],
        pinned: false,
        createdAt: now,
        updatedAt: now,
        revision: nextRevision++,
      };
      snippets.push(created);
      return response({ snippet: created }, 201);
    }

    if (url.startsWith('/api/snippets/')) {
      const id = decodeURIComponent(url.slice('/api/snippets/'.length));
      const index = snippets.findIndex((snippet) => snippet.id === id);
      if (index === -1) return response({ error: 'Snippet not found.' }, 404);
      const current = snippets[index];
      if (method === 'GET') return response({ snippet: current });
      if (method === 'DELETE') {
        snippets = snippets.filter((snippet) => snippet.id !== id);
        return response({ ok: true });
      }
      if (method === 'PATCH') {
        const title = body.title !== undefined ? body.title : current.title;
        const nextBody = body.body !== undefined ? body.body : current.body;
        const tags = body.tags !== undefined ? body.tags : current.tags;
        const pinned = body.pinned !== undefined ? body.pinned : current.pinned;
        const contentChanged =
          title !== current.title ||
          nextBody !== current.body ||
          JSON.stringify(tags) !== JSON.stringify(current.tags);
        const updated: Snippet = {
          ...current,
          title,
          body: nextBody,
          tags,
          pinned,
          revision: contentChanged ? nextRevision++ : current.revision,
          updatedAt: contentChanged ? new Date().toISOString() : current.updatedAt,
        };
        snippets[index] = updated;
        return response({ snippet: updated });
      }
      return response({ error: 'Not found.' }, 404);
    }

    if (url === '/api/scratchpad' && method === 'GET') {
      return response({ content: scratchpad });
    }

    if (url === '/api/scratchpad' && method === 'PUT') {
      if (typeof body?.content !== 'string') {
        return response({ error: 'Scratchpad content must be text.' }, 400);
      }
      scratchpad = body.content;
      return response({ ok: true, content: scratchpad });
    }

    const [pathname, queryString = ''] = url.split('?');
    const searchParams = new URLSearchParams(queryString);

    if (pathname === '/api/export' && method === 'GET') {
      const tag = searchParams.get('tag')?.trim().toLowerCase();
      const exportedSnippets = tag
        ? sortSnippets(snippets).filter((snippet) => snippet.tags.some((t) => t.toLowerCase() === tag))
        : sortSnippets(snippets);
      return response({
        version: 1,
        exportedAt: '2026-01-05T00:00:00.000Z',
        nextRevision,
        snippets: exportedSnippets,
        scratchpad,
      });
    }

    const validateImportBody = (doc: any): string | null => {
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return 'Import file must contain a JSON object.';
      }
      const allowed = new Set(['version', 'exportedAt', 'nextRevision', 'snippets', 'scratchpad']);
      for (const key of Object.keys(doc)) {
        if (!allowed.has(key)) return `Unknown import field: ${key}.`;
      }
      if (doc.version !== 1) return 'Only data version 1 is supported.';
      if (!Array.isArray(doc.snippets) || typeof doc.scratchpad !== 'string') {
        return 'Import fields are invalid.';
      }
      if (
        doc.snippets.some(
          (snippet: any) =>
            !snippet ||
            typeof snippet.id !== 'string' ||
            typeof snippet.title !== 'string' ||
            typeof snippet.body !== 'string' ||
            !Array.isArray(snippet.tags),
        )
      ) {
        return 'Snippet fields are invalid.';
      }
      return null;
    };

    if (pathname === '/api/import/preview' && method === 'POST') {
      const errorMsg = validateImportBody(body);
      if (errorMsg) return response({ error: errorMsg }, 400);
      const mode = searchParams.get('mode') ?? 'replace';
      const existingIds = new Set(snippets.map((s) => s.id));
      let creates = 0;
      let updates = 0;
      let skipped = 0;
      for (const incoming of body.snippets as Snippet[]) {
        if (!existingIds.has(incoming.id)) {
          creates += 1;
        } else {
          const local = snippets.find((s) => s.id === incoming.id)!;
          if (local.title === incoming.title && local.body === incoming.body) {
            skipped += 1;
          } else {
            updates += 1;
          }
        }
      }
      const estimatedBytes = JSON.stringify({
        version: 1,
        nextRevision: mode === 'merge' ? nextRevision + creates : body.nextRevision ?? nextRevision,
        snippets: body.snippets,
        scratchpad: body.scratchpad,
      }).length;
      return response({
        valid: true,
        creates,
        updates,
        skipped,
        conflicts: [],
        estimatedBytes,
      });
    }

    if (pathname === '/api/import' && method === 'POST') {
      const errorMsg = validateImportBody(body);
      if (errorMsg) return response({ error: errorMsg }, 400);
      const mode = searchParams.get('mode') ?? 'replace';
      const policy = searchParams.get('scratchpadPolicy') ?? 'keep';
      if (mode === 'merge') {
        for (const incoming of body.snippets as Snippet[]) {
          const idx = snippets.findIndex((s) => s.id === incoming.id);
          if (idx === -1) {
            snippets.push({ ...incoming, tags: [...incoming.tags], revision: nextRevision++ });
          } else if (snippets[idx].title !== incoming.title || snippets[idx].body !== incoming.body) {
            snippets[idx] = { ...incoming, tags: [...incoming.tags], revision: nextRevision++ };
          }
        }
        if (policy === 'replace') {
          scratchpad = body.scratchpad;
        } else if (policy === 'append' && body.scratchpad.length > 0) {
          scratchpad = scratchpad.length > 0 ? `${scratchpad}\n\n${body.scratchpad}` : body.scratchpad;
        }
        return response({ ok: true, creates: body.snippets.length, updates: 0, skipped: 0, conflicts: [] });
      }
      snippets = body.snippets.map((snippet: Snippet) => ({ ...snippet, tags: [...snippet.tags] }));
      scratchpad = body.scratchpad;
      if (typeof body.nextRevision === 'number') nextRevision = body.nextRevision;
      return response({ ok: true });
    }

    return response({ error: 'Not found.' }, 404);
  });

  globalThis.fetch = fetchMock as unknown as typeof fetch;

  return {
    fetchMock,
    calls,
    get snippets() {
      return snippets;
    },
    getScratchpad: () => scratchpad,
    setFailure: (handler) => {
      failure = handler;
    },
    holdNext: (method, url) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = { method, url, promise, release, hit: false };
      return { release };
    },
  };
}

let createdBlobs: Blob[] = [];
let downloads: Array<{ filename: string; url: string }> = [];
let clipboardWrite: ReturnType<typeof vi.fn>;

function setClipboard(impl?: (text: string) => Promise<void>): ReturnType<typeof vi.fn> {
  clipboardWrite = vi.fn(impl ?? (async () => undefined));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });
  return clipboardWrite;
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read blob.'));
    reader.readAsText(blob);
  });
}

function readDownloadedBlob(): Promise<string> {
  const download = downloads[downloads.length - 1];
  if (!download) throw new Error('No download captured.');
  const index = Number(download.url.slice('blob:test/'.length)) - 1;
  return readBlob(createdBlobs[index]);
}

function listRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'Snippets' });
}

function listTitles(): string[] {
  return within(listRegion())
    .queryAllByRole('listitem')
    .map((item) => item.querySelector('.snippet-title')?.textContent ?? '');
}

function scratchpadRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'Scratchpad' });
}

function editorRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'Snippet editor' });
}

function scratchpadInput(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'Scratchpad' }) as HTMLTextAreaElement;
}

async function renderLoaded(): Promise<void> {
  render(<App />);
  await waitFor(() => {
    expect(scratchpadInput()).toBeEnabled();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });
}

beforeEach(() => {
  createdBlobs = [];
  downloads = [];
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:test/${createdBlobs.length}`;
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ filename: this.download, url: this.href });
  });
  setClipboard();
  vi.spyOn(window, 'confirm').mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ui.empty-states', () => {
  it('opens with empty states and only calls the local API', async () => {
    const api = createFakeApi();
    await renderLoaded();

    expect(screen.getByRole('heading', { name: 'Markdown Snippets & Scratchpad' })).toBeInTheDocument();
    expect(screen.getByText('No snippets yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New snippet' })).toBeEnabled();
    expect(scratchpadInput()).toHaveAttribute('placeholder', 'Start writing…');
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled();

    expect(api.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of api.calls) {
      expect(call.url.startsWith('/api/')).toBe(true);
      expect(call.url.startsWith('http')).toBe(false);
    }
  });
});

describe('ui.snippet-crud-validation', () => {
  it('creates a snippet immediately and shows it in the list', async () => {
    const api = createFakeApi();
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '+ New snippet' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'My snippet' } });
    fireEvent.change(screen.getByLabelText('Tags (optional, comma separated)'), {
      target: { value: 'work, docs' },
    });
    fireEvent.change(screen.getByLabelText('Markdown body'), {
      target: { value: '# Hello\n\nSome **bold** text' },
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(within(editorRegion()).getByText('Saved')).toBeInTheDocument());
    expect(api.calls.filter((call) => call.method === 'POST' && call.url === '/api/snippets')).toHaveLength(1);
    const postCall = api.calls.find((call) => call.method === 'POST' && call.url === '/api/snippets');
    expect(postCall?.body).toMatchObject({
      title: 'My snippet',
      body: '# Hello\n\nSome **bold** text',
      tags: ['work', 'docs'],
    });
    expect(postCall?.body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    expect(listTitles()).toEqual(['My snippet']);
    expect(within(listRegion()).getByText('work')).toBeInTheDocument();
    expect(within(listRegion()).getByText('docs')).toBeInTheDocument();
    expect(within(listRegion()).getByText('Edited')).toBeInTheDocument();
    expect(within(editorRegion()).getByRole('heading', { name: 'Preview' })).toBeInTheDocument();
  });

  it('refuses empty, whitespace and over-limit values without sending a request', async () => {
    const api = createFakeApi();
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '+ New snippet' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Title is required.')).toBeInTheDocument();
    expect(screen.getByText('Body is required.')).toBeInTheDocument();
    expect(api.calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } });
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: ' \n ' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Title is required.')).toBeInTheDocument();
    expect(screen.getByText('Body is required.')).toBeInTheDocument();
    expect(api.calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'a'.repeat(201) } });
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'b'.repeat(100001) } });
    fireEvent.change(screen.getByLabelText('Tags (optional, comma separated)'), {
      target: { value: Array.from({ length: 21 }, (_, index) => `tag${index}`).join(',') },
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Title must be at most 200 characters.')).toBeInTheDocument();
    expect(screen.getByText('Body must be at most 100,000 characters.')).toBeInTheDocument();
    expect(screen.getByText('Use at most 20 tags.')).toBeInTheDocument();
    expect(api.calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('edits title, body and tags and updates list and preview', async () => {
    const api = createFakeApi({ snippets: [makeSnippet()] });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));
    expect(screen.getByLabelText('Title')).toHaveValue('Alpha');
    expect(screen.getByLabelText('Markdown body')).toHaveValue('# Alpha\n\nBody text');

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Beta' } });
    fireEvent.change(screen.getByLabelText('Tags (optional, comma separated)'), {
      target: { value: 'two, three' },
    });
    fireEvent.change(screen.getByLabelText('Markdown body'), {
      target: { value: '# Beta\n\n*emphasised*' },
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(within(editorRegion()).getByText('Saved')).toBeInTheDocument());
    const patchCall = api.calls.find((call) => call.method === 'PATCH');
    expect(patchCall?.body).toEqual({
      title: 'Beta',
      body: '# Beta\n\n*emphasised*',
      tags: ['two', 'three'],
    });
    expect(listTitles()).toEqual(['Beta']);
    expect(within(listRegion()).getByText('two')).toBeInTheDocument();
    const preview = within(screen.getByRole('region', { name: 'Snippet editor' })).getByLabelText(
      'Markdown preview',
    );
    await waitFor(() => expect(preview.querySelector('h1')?.textContent).toBe('Beta'));
    expect(preview.querySelector('em')?.textContent).toBe('emphasised');
  });

  it('pins and unpins, sends only pinned, and reorders the list', async () => {
    const api = createFakeApi({
      snippets: [
        makeSnippet({ id: ID1, title: 'A', body: 'Same body', tags: [], revision: 1 }),
        makeSnippet({ id: ID2, title: 'B', body: 'Same body', tags: [], revision: 2 }),
      ],
    });
    await renderLoaded();
    const user = userEvent.setup();
    expect(listTitles()).toEqual(['B', 'A']);

    await user.click(within(listRegion()).getByRole('button', { name: /^A/ }));
    await user.click(screen.getByRole('button', { name: 'Pin' }));

    await waitFor(() => expect(listTitles()).toEqual(['A', 'B']));
    const pinCall = api.calls.find((call) => call.method === 'PATCH');
    expect(pinCall?.body).toEqual({ pinned: true });
    expect(Object.keys(pinCall?.body ?? {})).toEqual(['pinned']);
    expect(within(listRegion()).getByText('Pinned')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unpin' }));
    await waitFor(() => expect(listTitles()).toEqual(['B', 'A']));
    const calls = api.calls.filter((call) => call.method === 'PATCH');
    expect(calls[calls.length - 1]?.body).toEqual({ pinned: false });
  });

  it('asks before deleting and removes only on confirm', async () => {
    const api = createFakeApi({ snippets: [makeSnippet()] });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    let dialog = screen.getByRole('dialog', { name: 'Delete snippet?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(listTitles()).toEqual(['Alpha']);
    expect(api.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    dialog = screen.getByRole('dialog', { name: 'Delete snippet?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete snippet' }));
    await waitFor(() => expect(screen.getByText('No snippets yet')).toBeInTheDocument());
    expect(api.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
    expect(api.snippets).toEqual([]);
  });

  it('disables controls in flight and sends one create on double click', async () => {
    const api = createFakeApi();
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '+ New snippet' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Double' } });
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Body' } });

    const hold = api.holdNext('POST', '/api/snippets');
    const saveButton = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled());
    expect(screen.getByLabelText('Title')).toBeDisabled();
    expect(screen.getByLabelText('Markdown body')).toBeDisabled();
    expect(api.calls.filter((call) => call.method === 'POST' && call.url === '/api/snippets')).toHaveLength(1);

    hold.release();
    await waitFor(() => expect(within(editorRegion()).getByText('Saved')).toBeInTheDocument());
    expect(api.calls.filter((call) => call.method === 'POST' && call.url === '/api/snippets')).toHaveLength(1);
  });

  it('shows API validation errors and keeps the data', async () => {
    const api = createFakeApi({ snippets: [makeSnippet()] });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Changed' } });
    api.setFailure((method) =>
      method === 'PATCH' ? { status: 400, body: { error: 'Title is required.', fields: { title: 'Title is required.' } } } : null,
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(editorRegion()).getAllByText('Title is required.').length).toBeGreaterThan(0));
    expect(api.snippets[0].body).toBe('# Alpha\n\nBody text');
    expect(screen.getByLabelText('Markdown body')).toBeEnabled();
  });
});

describe('ui.confirm-popups', () => {
  it('uses an in-app dialog, handles Escape and Cancel, and restores focus', async () => {
    const api = createFakeApi({ snippets: [makeSnippet()], scratchpad: 'keep me' });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));

    const deleteButton = screen.getByRole('button', { name: 'Delete' });
    await user.click(deleteButton);
    const dialog = screen.getByRole('dialog', { name: 'Delete snippet?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const confirmButton = within(dialog).getByRole('button', { name: 'Delete snippet' });
    const cancelButton = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(confirmButton).toHaveFocus();
    expect(confirmButton).toHaveClass('btn-confirm-danger');
    expect(cancelButton).toHaveClass('btn-text');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(listTitles()).toEqual(['Alpha']);
    expect(deleteButton).toHaveFocus();

    const clearButton = within(scratchpadRegion()).getByRole('button', { name: 'Clear' });
    await user.click(clearButton);
    let clearDialog = screen.getByRole('dialog', { name: 'Clear scratchpad?' });
    expect(within(clearDialog).getByRole('button', { name: 'Clear scratchpad' })).toHaveFocus();
    await user.click(within(clearDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(scratchpadInput()).toHaveValue('keep me');
    expect(clearButton).toHaveFocus();

    await user.click(clearButton);
    clearDialog = screen.getByRole('dialog', { name: 'Clear scratchpad?' });
    await user.keyboard('{Escape}');
    expect(scratchpadInput()).toHaveValue('keep me');
    expect(api.getScratchpad()).toBe('keep me');
    expect(window.confirm).not.toHaveBeenCalled();
  });
});

describe('ui.search-copy', () => {
  it('searches case-insensitively across title, body and tags and clears', async () => {
    const api = createFakeApi({
      snippets: [
        makeSnippet({ id: ID1, title: 'Alpha notes', body: 'plain', tags: ['work'], revision: 1 }),
        makeSnippet({ id: ID2, title: 'Beta', body: 'contains ALPHA in body', tags: ['home'], revision: 2 }),
        makeSnippet({ id: ID3, title: 'Gamma', body: 'plain', tags: ['alpha-tag'], revision: 3 }),
      ],
    });
    await renderLoaded();
    const search = screen.getByRole('searchbox', { name: 'Search snippets' });

    fireEvent.change(search, { target: { value: 'NOTES' } });
    expect(listTitles()).toEqual(['Alpha notes']);
    fireEvent.change(search, { target: { value: 'alpha in body' } });
    expect(listTitles()).toEqual(['Beta']);
    fireEvent.change(search, { target: { value: 'ALPHA-TAG' } });
    expect(listTitles()).toEqual(['Gamma']);

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No snippets match "zzz"')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear search' }));
    expect(listTitles()).toHaveLength(3);
    expect(search).toHaveValue('');

    fireEvent.change(search, { target: { value: 'beta' } });
    expect(listTitles()).toEqual(['Beta']);
    fireEvent.change(search, { target: { value: '' } });
    expect(listTitles()).toHaveLength(3);
    expect(api.snippets).toHaveLength(3);
  });

  it('copies raw Markdown and reports clipboard failures without breaking the editor', async () => {
    const snippet = makeSnippet({ body: '# Copy me\n\n- item' });
    createFakeApi({ snippets: [snippet] });
    await renderLoaded();
    const user = userEvent.setup();
    setClipboard();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(within(editorRegion()).getByText('Copied')).toBeInTheDocument());
    expect(clipboardWrite).toHaveBeenCalledWith('# Copy me\n\n- item');

    setClipboard(async () => {
      throw new Error('denied');
    });
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(within(editorRegion()).getByText('Could not copy to clipboard.')).toBeInTheDocument());
    expect(screen.getByLabelText('Markdown body')).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Still editable' } });
    expect(screen.getByLabelText('Markdown body')).toHaveValue('Still editable');
  });
});

describe('ui.scratchpad', () => {
  it('waits for the initial load and autosaves once debounced', async () => {
    const api = createFakeApi();
    const hold = api.holdNext('GET', '/api/scratchpad');
    render(<App />);
    await waitFor(() => expect(api.calls.some((call) => call.url === '/api/scratchpad')).toBe(true));
    expect(scratchpadInput()).toBeDisabled();
    expect(within(scratchpadRegion()).getByText('Loading…')).toBeInTheDocument();
    hold.release();

    await waitFor(() => expect(scratchpadInput()).toBeEnabled());
    fireEvent.change(scratchpadInput(), { target: { value: 'hello' } });
    expect(api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad')).toHaveLength(0);
    await waitFor(() => expect(api.getScratchpad()).toBe('hello'), { timeout: 1500 });
    const puts = api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({ content: 'hello' });
    expect(within(scratchpadRegion()).getByText('Saved')).toBeInTheDocument();
  });

  it('flushes the latest content on pagehide and restores it after reload', async () => {
    const api = createFakeApi();
    await renderLoaded();
    fireEvent.change(scratchpadInput(), { target: { value: 'draft text' } });
    window.dispatchEvent(new Event('pagehide'));

    await waitFor(() => {
      const last = api.calls[api.calls.length - 1];
      expect(last.method).toBe('PUT');
      expect(last.url).toBe('/api/scratchpad');
      expect(last.body).toEqual({ content: 'draft text' });
      expect(last.keepalive).toBe(true);
    });
    await waitFor(() => expect(api.getScratchpad()).toBe('draft text'));

    cleanup();
    await renderLoaded();
    expect(scratchpadInput()).toHaveValue('draft text');
  });

  it('keeps an in-flight autosave for the current text alive across pagehide', async () => {
    const api = createFakeApi({ scratchpad: 'old' });
    await renderLoaded();
    const hold = api.holdNext('PUT', '/api/scratchpad');

    fireEvent.change(scratchpadInput(), { target: { value: 'current text' } });
    await waitFor(
      () =>
        expect(
          api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad'),
        ).toHaveLength(1),
      { timeout: 1500 },
    );
    const inFlight = api.calls.find((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    expect(inFlight?.body).toEqual({ content: 'current text' });
    expect(inFlight?.keepalive).toBe(true);

    window.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const putsWhileHidden = api.calls.filter(
      (call) => call.method === 'PUT' && call.url === '/api/scratchpad',
    );
    expect(putsWhileHidden).toHaveLength(1);
    expect(putsWhileHidden[0].keepalive).toBe(true);
    hold.release();

    await waitFor(() => expect(api.getScratchpad()).toBe('current text'), { timeout: 1500 });
    expect(within(scratchpadRegion()).getByText('Saved')).toBeInTheDocument();
    cleanup();
    await renderLoaded();
    expect(scratchpadInput()).toHaveValue('current text');
  });

  it('sends a pagehide flush through the ordered queue so the newest content wins', async () => {
    const api = createFakeApi({ scratchpad: 'old' });
    await renderLoaded();
    const hold = api.holdNext('PUT', '/api/scratchpad');

    fireEvent.change(scratchpadInput(), { target: { value: 'first' } });
    await waitFor(
      () =>
        expect(
          api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad'),
        ).toHaveLength(1),
      { timeout: 1500 },
    );

    fireEvent.change(scratchpadInput(), { target: { value: 'second' } });
    window.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const putsBeforeRelease = api.calls.filter(
      (call) => call.method === 'PUT' && call.url === '/api/scratchpad',
    ).length;
    hold.release();

    await waitFor(() => expect(api.getScratchpad()).toBe('second'), { timeout: 1500 });
    expect(putsBeforeRelease).toBe(1);
    const puts = api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    expect(puts.map((call) => call.body.content)).toEqual(['first', 'second']);
  });

  it('keeps keepalive pagehide flushes within the 64 KiB browser limit and still saves larger text', async () => {
    const api = createFakeApi({ scratchpad: 'old' });
    await renderLoaded();
    const large = 'x'.repeat(70 * 1024);

    fireEvent.change(scratchpadInput(), { target: { value: large } });
    window.dispatchEvent(new Event('pagehide'));

    await waitFor(() => expect(api.getScratchpad()).toBe(large), { timeout: 1500 });
    const puts = api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    expect(puts.some((call) => call.body.content === large)).toBe(true);
    for (const call of puts) {
      if (call.keepalive) {
        expect(new TextEncoder().encode(JSON.stringify(call.body)).length).toBeLessThanOrEqual(64 * 1024);
      }
    }
  });

  it('orders clear after an in-flight save and persists the empty scratchpad', async () => {
    const api = createFakeApi({ scratchpad: 'old' });
    await renderLoaded();
    const user = userEvent.setup();
    const hold = api.holdNext('PUT', '/api/scratchpad');

    fireEvent.change(scratchpadInput(), { target: { value: 'typed' } });
    await waitFor(
      () =>
        expect(
          api.calls.some((call) => call.method === 'PUT' && call.url === '/api/scratchpad'),
        ).toBe(true),
      { timeout: 1500 },
    );

    await user.click(within(scratchpadRegion()).getByRole('button', { name: 'Clear' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear scratchpad?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear scratchpad' }));
    hold.release();

    await waitFor(() => expect(api.getScratchpad()).toBe(''), { timeout: 1500 });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const puts = api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    expect(puts[puts.length - 1].body).toEqual({ content: '' });
    expect(scratchpadInput()).toHaveValue('');

    cleanup();
    await renderLoaded();
    expect(scratchpadInput()).toHaveValue('');
  });

  it('downloads the exact current scratchpad as scratchpad.md', async () => {
    createFakeApi({ scratchpad: '# Note\n\nExact text\n' });
    await renderLoaded();
    const user = userEvent.setup();
    fireEvent.change(scratchpadInput(), { target: { value: 'exact current\n' } });
    await user.click(within(scratchpadRegion()).getByRole('button', { name: 'Download .md' }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].filename).toBe('scratchpad.md');
    expect(await readDownloadedBlob()).toBe('exact current\n');
  });

  it('shows Not saved and retries after an autosave failure', async () => {
    const api = createFakeApi();
    await renderLoaded();
    const user = userEvent.setup();
    api.setFailure((method, url) =>
      method === 'PUT' && url === '/api/scratchpad' ? { status: 500, body: { error: 'Save failed.' } } : null,
    );
    fireEvent.change(scratchpadInput(), { target: { value: 'oops' } });
    await waitFor(() => expect(within(scratchpadRegion()).getByText('Not saved')).toBeInTheDocument(), {
      timeout: 1500,
    });
    expect(scratchpadInput()).toHaveValue('oops');

    api.setFailure(null);
    await user.click(within(scratchpadRegion()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.getScratchpad()).toBe('oops'));
    expect(within(scratchpadRegion()).getByText('Saved')).toBeInTheDocument();
  });

  it('aborts export with a visible error when the scratchpad flush fails', async () => {
    const api = createFakeApi({ scratchpad: 'old' });
    await renderLoaded();
    const user = userEvent.setup();
    api.setFailure((method, url) =>
      method === 'PUT' && url === '/api/scratchpad' ? { status: 500, body: { error: 'Save failed.' } } : null,
    );
    fireEvent.change(scratchpadInput(), { target: { value: 'pending' } });
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(screen.getByText('Scratchpad save failed.')).toBeInTheDocument());
    expect(api.getScratchpad()).toBe('old');
    expect(downloads).toHaveLength(0);
  });
});

describe('ui.preview-performance', () => {
  it('updates editor text immediately and delays both Markdown previews', async () => {
    createFakeApi({
      snippets: [makeSnippet({ body: '# Old body' })],
      scratchpad: '# Old scratchpad',
    });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));
    const editorPreview = within(editorRegion()).getByLabelText('Markdown preview');
    const scratchPreview = within(scratchpadRegion()).getByRole('region', { name: 'Scratchpad preview' });
    await waitFor(() => expect(scratchPreview.querySelector('h1')?.textContent).toBe('Old scratchpad'));

    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: '# New body' } });
    expect(screen.getByLabelText('Markdown body')).toHaveValue('# New body');
    expect(editorPreview.querySelector('h1')?.textContent).toBe('Old body');
    await waitFor(() => expect(editorPreview.querySelector('h1')?.textContent).toBe('New body'));

    fireEvent.change(scratchpadInput(), { target: { value: '# New scratchpad' } });
    expect(scratchpadInput()).toHaveValue('# New scratchpad');
    expect(scratchPreview.querySelector('h1')?.textContent).toBe('Old scratchpad');
    await waitFor(() => expect(scratchPreview.querySelector('h1')?.textContent).toBe('New scratchpad'));
  });
});

describe('ui.preview-xss', () => {
  it('renders previews safely for snippets and the scratchpad', async () => {
    const payload =
      '# Safe heading\n\n<script>window.__xss = 1</script><img src=x onerror="window.__xss = 2">\n\n[bad](javascript:alert(1))';
    createFakeApi({ snippets: [makeSnippet({ body: payload })], scratchpad: payload });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));

    await waitFor(() => {
      const previews = document.querySelectorAll('.markdown-preview');
      expect(previews).toHaveLength(2);
      for (const preview of previews) {
        expect(preview.querySelector('h1')?.textContent).toBe('Safe heading');
      }
    });
    for (const preview of document.querySelectorAll('.markdown-preview')) {
      expect(preview.querySelector('h1')?.textContent).toBe('Safe heading');
      expect(preview.querySelector('script')).toBeNull();
      expect(preview.querySelector('img')).toBeNull();
      expect((preview as HTMLElement).innerHTML).toContain('&lt;script&gt;');
      expect((preview as HTMLElement).innerHTML).not.toMatch(/href="javascript:/i);
    }
    expect((window as any).__xss).toBeUndefined();
  });
});

describe('ui.import-export', () => {
  it('exports all snippets and the current scratchpad as one JSON file', async () => {
    const api = createFakeApi({
      snippets: [makeSnippet({ id: ID1, title: 'Alpha' })],
      scratchpad: 'old',
    });
    await renderLoaded();
    const user = userEvent.setup();
    fireEvent.change(scratchpadInput(), { target: { value: 'current scratch' } });
    await user.click(screen.getByRole('button', { name: 'Export' }));

    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].filename).toBe('snippets-export.json');
    const exported = JSON.parse(await readDownloadedBlob());
    expect(exported.version).toBe(1);
    expect(Number.isFinite(Date.parse(exported.exportedAt))).toBe(true);
    expect(exported.snippets).toHaveLength(1);
    expect(exported.snippets[0].id).toBe(ID1);
    expect(exported.scratchpad).toBe('current scratch');
    expect(api.getScratchpad()).toBe('current scratch');
    const putIndex = api.calls.findIndex((call) => call.method === 'PUT' && call.url === '/api/scratchpad');
    const exportIndex = api.calls.findIndex((call) => call.url === '/api/export');
    expect(putIndex).toBeGreaterThanOrEqual(0);
    expect(exportIndex).toBeGreaterThan(putIndex);
  });

  it('previews and imports valid files after confirmation, cancelling pending scratchpad edits', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ id: ID1, title: 'Old' })], scratchpad: 'old' });
    await renderLoaded();
    const user = userEvent.setup();
    const fileInput = screen.getByLabelText('Import JSON file');
    fireEvent.change(scratchpadInput(), { target: { value: 'pending' } });

    const imported = {
      version: 1,
      exportedAt: '2026-02-01T10:00:00.000Z',
      nextRevision: 2,
      snippets: [
        makeSnippet({ id: ID2, title: 'Imported', revision: 1, tags: ['imported'] }),
      ],
      scratchpad: 'from file',
    };
    const file = new File([JSON.stringify(imported)], 'import.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const dialog = await screen.findByRole('dialog', { name: /Import Preview: import\.json/i });
    expect(within(dialog).getByText('Creates: 1')).toBeInTheDocument();
    expect(within(dialog).getByText(/Replace mode will overwrite/i)).toBeInTheDocument();
    expect(api.calls.filter((call) => call.url.startsWith('/api/import/preview'))).toHaveLength(1);
    expect(api.calls.filter((call) => call.url === '/api/import' || call.url.startsWith('/api/import?'))).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: 'Confirm import' }));
    await waitFor(() => expect(screen.getByText('Imported.')).toBeInTheDocument());
    expect(listTitles()).toEqual(['Imported']);
    expect(scratchpadInput()).toHaveValue('from file');
    const importCall = api.calls.find((call) => call.method === 'POST' && call.url.startsWith('/api/import?'));
    expect(importCall?.body.exportedAt).toBe('2026-02-01T10:00:00.000Z');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(api.getScratchpad()).toBe('from file');
    expect(scratchpadInput()).toHaveValue('from file');
  });

  it('supports Merge mode, Scratchpad policy recomputation, and Cancel without mutating state', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ id: ID1, title: 'Existing' })], scratchpad: 'local pad' });
    await renderLoaded();
    const user = userEvent.setup();

    await user.selectOptions(screen.getByLabelText('Import mode'), 'merge');
    const policySelect = screen.getByLabelText('Scratchpad policy');
    await user.selectOptions(policySelect, 'append');

    const incoming = {
      version: 1,
      nextRevision: 2,
      snippets: [makeSnippet({ id: ID2, title: 'Merged', revision: 1 })],
      scratchpad: 'remote pad',
    };
    const file = new File([JSON.stringify(incoming)], 'merge.json', { type: 'application/json' });
    fireEvent.change(screen.getByLabelText('Import JSON file'), { target: { files: [file] } });

    const dialog = await screen.findByRole('dialog', { name: /Import Preview: merge\.json/i });
    expect(within(dialog).queryByText(/Replace mode will overwrite/i)).not.toBeInTheDocument();
    expect(api.calls.some((call) => call.url === '/api/import/preview?mode=merge&scratchpadPolicy=append')).toBe(true);

    // Changing policy in modal recomputes preview
    await user.selectOptions(within(dialog).getByLabelText('Preview scratchpad policy'), 'replace');
    await waitFor(() =>
      expect(api.calls.some((call) => call.url === '/api/import/preview?mode=merge&scratchpadPolicy=replace')).toBe(
        true,
      ),
    );

    // Cancel leaves state untouched
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(listTitles()).toEqual(['Existing']);
    expect(scratchpadInput()).toHaveValue('local pad');
    expect(api.calls.filter((call) => call.url.startsWith('/api/import?'))).toHaveLength(0);

    // Re-open and Confirm merge
    fireEvent.change(screen.getByLabelText('Import JSON file'), { target: { files: [file] } });
    const dialog2 = await screen.findByRole('dialog', { name: /Import Preview: merge\.json/i });
    await user.click(within(dialog2).getByRole('button', { name: 'Confirm import' }));
    await waitFor(() => expect(screen.getByText('Imported.')).toBeInTheDocument());
    expect(listTitles()).toEqual(['Merged', 'Existing']);
    expect(scratchpadInput()).toHaveValue('remote pad');
  });

  it('recomputes preview when switching mode inside the modal and toggles the replace warning', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ id: ID1, title: 'Existing' })], scratchpad: 'local pad' });
    await renderLoaded();
    const user = userEvent.setup();

    const incoming = {
      version: 1,
      nextRevision: 2,
      snippets: [makeSnippet({ id: ID2, title: 'Incoming', revision: 1 })],
      scratchpad: 'incoming pad',
    };
    const file = new File([JSON.stringify(incoming)], 'switch.json', { type: 'application/json' });
    fireEvent.change(screen.getByLabelText('Import JSON file'), { target: { files: [file] } });

    const dialog = await screen.findByRole('dialog', { name: /Import Preview: switch\.json/i });
    expect(within(dialog).getByText(/Replace mode will overwrite/i)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText('Preview scratchpad policy')).not.toBeInTheDocument();

    // Switch from Replace to Merge inside the modal
    await user.selectOptions(within(dialog).getByLabelText('Preview import mode'), 'merge');
    await waitFor(() =>
      expect(api.calls.some((call) => call.url === '/api/import/preview?mode=merge&scratchpadPolicy=keep')).toBe(true),
    );
    expect(within(dialog).queryByText(/Replace mode will overwrite/i)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Preview scratchpad policy')).toBeInTheDocument();

    // Switch back to Replace inside the modal
    await user.selectOptions(within(dialog).getByLabelText('Preview import mode'), 'replace');
    await waitFor(() =>
      expect(api.calls.filter((call) => call.url === '/api/import/preview?mode=replace')).toHaveLength(2),
    );
    expect(within(dialog).getByText(/Replace mode will overwrite/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.calls.filter((call) => call.url.startsWith('/api/import?'))).toHaveLength(0);
  });

  it('rejects invalid import files and leaves data unchanged', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ title: 'Keep' })], scratchpad: 'keep' });
    await renderLoaded();
    const fileInput = screen.getByLabelText('Import JSON file');

    const invalidJson = new File(['{not json'], 'bad.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [invalidJson] } });
    await waitFor(() => expect(screen.getByText('Import file is not valid JSON.')).toBeInTheDocument());

    const unknownField = new File(
      [JSON.stringify({ version: 1, nextRevision: 2, snippets: [], scratchpad: '', extra: true })],
      'unknown.json',
      { type: 'application/json' },
    );
    fireEvent.change(fileInput, { target: { files: [unknownField] } });
    await waitFor(() => expect(screen.getByText('Unknown import field: extra.')).toBeInTheDocument());

    expect(listTitles()).toEqual(['Keep']);
    expect(scratchpadInput()).toHaveValue('keep');
    expect(api.snippets[0].title).toBe('Keep');

    const tooLarge = new File(['x'.repeat(5 * 1024 * 1024 + 1)], 'big.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [tooLarge] } });
    await waitFor(() => expect(screen.getByText('Import file must be 5 MB or smaller.')).toBeInTheDocument());
    expect(api.calls.filter((call) => call.url.startsWith('/api/import/preview'))).toHaveLength(1);
    expect(api.calls.filter((call) => call.url === '/api/import' || call.url.startsWith('/api/import?'))).toHaveLength(0);
  });

  it('keeps pending scratchpad edits and leaves the Saving status when an import is rejected', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ title: 'Keep' })], scratchpad: 'old' });
    await renderLoaded();
    const fileInput = screen.getByLabelText('Import JSON file');
    fireEvent.change(scratchpadInput(), { target: { value: 'pending edit' } });

    const invalid = new File(
      [JSON.stringify({ version: 1, nextRevision: 2, snippets: [], scratchpad: '', extra: true })],
      'invalid.json',
      { type: 'application/json' },
    );
    fireEvent.change(fileInput, { target: { files: [invalid] } });

    await waitFor(() => expect(screen.getByText('Unknown import field: extra.')).toBeInTheDocument(), {
      timeout: 1500,
    });
    expect(scratchpadInput()).toHaveValue('pending edit');
    await waitFor(() => expect(api.getScratchpad()).toBe('pending edit'), { timeout: 1500 });
    expect(within(scratchpadRegion()).getByText('Saved')).toBeInTheDocument();
    expect(within(scratchpadRegion()).queryByText('Saving…')).not.toBeInTheDocument();
    expect(listTitles()).toEqual(['Keep']);
  });
});

describe('ui.error-states', () => {
  it('shows not-found, save failure and clipboard failure errors without crashing', async () => {
    const api = createFakeApi({ snippets: [makeSnippet()] });
    await renderLoaded();
    const user = userEvent.setup();
    await user.click(within(listRegion()).getByRole('button', { name: /Alpha/ }));

    api.setFailure((method) =>
      method === 'PATCH' ? { status: 404, body: { error: 'Snippet not found.' } } : null,
    );
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Changed body' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(editorRegion()).getByText('Snippet not found.')).toBeInTheDocument());
    expect(screen.getByLabelText('Markdown body')).toBeEnabled();
    expect(listTitles()).toEqual(['Alpha']);

    api.setFailure((method) =>
      method === 'PATCH' ? { status: 500, body: { error: 'Saving failed. Check that the data file is writable.' } } : null,
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(
        within(editorRegion()).getByText('Saving failed. Check that the data file is writable.'),
      ).toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Title')).toBeEnabled();

    api.setFailure(null);
    setClipboard(async () => {
      throw new Error('denied');
    });
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() =>
      expect(within(editorRegion()).getByText('Could not copy to clipboard.')).toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Markdown body')).toBeEnabled();
  });
});

describe('ui.storage-warning', () => {
  it('shows the degraded warning and disables mutations and export', async () => {
    createFakeApi({ degraded: true });
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByText(
          'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.',
        ),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText('No snippets yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '+ New snippet' })).toBeDisabled();
    expect(scratchpadInput()).toBeDisabled();
    expect(within(scratchpadRegion()).getByRole('button', { name: 'Clear' })).toBeDisabled();
  });
});

describe('ui.storage-isolation', () => {
  it('does not touch unrelated localStorage keys or store app data there', async () => {
    localStorage.setItem('unrelated:sentinel', 'keep-me');
    const api = createFakeApi({ snippets: [makeSnippet()], scratchpad: 'seed' });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '+ New snippet' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Local check' } });
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Body' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(editorRegion()).getByText('Saved')).toBeInTheDocument());

    const fileInput = screen.getByLabelText('Import JSON file');
    const file = new File(
      [
        JSON.stringify({
          version: 1,
          nextRevision: 2,
          snippets: [makeSnippet({ id: ID3, title: 'Imported', revision: 1 })],
          scratchpad: 'imported',
        }),
      ],
      'import.json',
      { type: 'application/json' },
    );
    fireEvent.change(fileInput, { target: { files: [file] } });
    const importDialog = await screen.findByRole('dialog', { name: /Import Preview/i });
    await user.click(within(importDialog).getByRole('button', { name: 'Confirm import' }));
    await waitFor(() => expect(screen.getByText('Imported.')).toBeInTheDocument());

    await user.click(within(scratchpadRegion()).getByRole('button', { name: 'Clear' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear scratchpad?' });
    await user.click(within(dialog).getByRole('button', { name: 'Clear scratchpad' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(api.getScratchpad()).toBe(''));

    expect(localStorage.getItem('unrelated:sentinel')).toBe('keep-me');
    expect(localStorage.length).toBe(1);
    expect(localStorage.key(0)).toBe('unrelated:sentinel');
  });
});
