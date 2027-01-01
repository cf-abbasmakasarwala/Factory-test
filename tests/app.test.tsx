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

    if (url === '/api/export' && method === 'GET') {
      return response({
        version: 1,
        exportedAt: '2026-01-05T00:00:00.000Z',
        nextRevision,
        snippets: sortSnippets(snippets),
        scratchpad,
      });
    }

    if (url === '/api/import' && method === 'POST') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response({ error: 'Import file must contain a JSON object.' }, 400);
      }
      const allowed = new Set(['version', 'exportedAt', 'nextRevision', 'snippets', 'scratchpad']);
      for (const key of Object.keys(body)) {
        if (!allowed.has(key)) return response({ error: `Unknown import field: ${key}.` }, 400);
      }
      if (body.version !== 1) return response({ error: 'Only data version 1 is supported.' }, 400);
      if (!Array.isArray(body.snippets) || typeof body.scratchpad !== 'string') {
        return response({ error: 'Import fields are invalid.' }, 400);
      }
      if (
        body.snippets.some(
          (snippet: any) =>
            !snippet ||
            typeof snippet.id !== 'string' ||
            typeof snippet.title !== 'string' ||
            typeof snippet.body !== 'string' ||
            !Array.isArray(snippet.tags),
        )
      ) {
        return response({ error: 'Snippet fields are invalid.' }, 400);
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

  it('imports valid files and cancels pending scratchpad edits before replacing data', async () => {
    const api = createFakeApi({ snippets: [makeSnippet({ id: ID1, title: 'Old' })], scratchpad: 'old' });
    await renderLoaded();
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

    await waitFor(() => expect(screen.getByText('Imported.')).toBeInTheDocument());
    expect(listTitles()).toEqual(['Imported']);
    expect(scratchpadInput()).toHaveValue('from file');
    const importCall = api.calls.find((call) => call.method === 'POST' && call.url === '/api/import');
    expect(importCall?.body.exportedAt).toBe('2026-02-01T10:00:00.000Z');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(api.getScratchpad()).toBe('from file');
    expect(scratchpadInput()).toHaveValue('from file');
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
    expect(api.calls.filter((call) => call.url === '/api/import')).toHaveLength(1);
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

describe('ui.template-insertion', () => {
  it('prompts for placeholders and inserts substituted text into scratchpad', async () => {
    const api = createFakeApi({
      snippets: [makeSnippet({ title: 'Incident', body: 'Service: {{service_name}}\nDate: {{date}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Incident/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(dialog).getByLabelText('service_name'), 'payments');
    await user.type(within(dialog).getByLabelText('date'), '2027-01-01');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(scratchpadInput().value).toBe('Service: payments\nDate: 2027-01-01');
    await waitFor(() => expect(api.getScratchpad()).toBe('Service: payments\nDate: 2027-01-01'));
    await waitFor(() =>
      expect(within(scratchpadRegion()).getByLabelText('Scratchpad preview')).toHaveTextContent(
        'Service: payments Date: 2027-01-01',
      ),
    );
  });

  it('inserts snippet without placeholders immediately without modal', async () => {
    const api = createFakeApi({
      snippets: [makeSnippet({ title: 'Plain', body: 'No placeholders {{}} {{a b}} {single}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Plain/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(scratchpadInput().value).toBe('No placeholders {{}} {{a b}} {single}');
    await waitFor(() => expect(api.getScratchpad()).toBe('No placeholders {{}} {{a b}} {single}'));
  });

  it('prompts once for duplicate placeholders, prefills inline defaults, and substitutes all occurrences', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Deploy', body: 'Env={{env:staging}} Target={{env}} User={{user}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Deploy/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    const envInput = within(dialog).getByLabelText('env') as HTMLInputElement;
    const userInput = within(dialog).getByLabelText('user') as HTMLInputElement;
    expect(within(dialog).getAllByRole('textbox')).toHaveLength(2);
    expect(envInput.value).toBe('staging');
    expect(userInput.value).toBe('');

    await user.clear(envInput);
    await user.type(envInput, 'production');
    await user.type(userInput, 'abbas');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));

    expect(scratchpadInput().value).toBe('Env=production Target=production User=abbas');
  });

  it('splices at placed cursor/selection and appends with newline when no caret placed', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Tag', body: '[TAG]' })],
      scratchpad: 'Hello world',
    });
    await renderLoaded();
    const user = userEvent.setup();

    // No caret placed -> appends with separating newline
    await user.click(within(listRegion()).getByRole('button', { name: /Tag/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    expect(scratchpadInput().value).toBe('Hello world\n[TAG]');

    // Place selection over "world" (indices 6..11) and insert again -> splices
    const textarea = scratchpadInput();
    fireEvent.focus(textarea);
    textarea.setSelectionRange(6, 11);
    fireEvent.select(textarea);

    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    expect(scratchpadInput().value).toBe('Hello [TAG]\n[TAG]');
  });

  it('submitting empty values uses default or empty string without trailing newline', async () => {
    createFakeApi({
      snippets: [
        makeSnippet({ id: ID1, title: 'OnlyVar', body: '{{note}}' }),
        makeSnippet({ id: ID2, title: 'WithDefault', body: 'Role={{role:viewer}} Note={{note}}' }),
      ],
      scratchpad: 'Existing',
    });
    await renderLoaded();
    const user = userEvent.setup();

    // Empty result on non-empty scratchpad with no caret should not add trailing newline
    await user.click(within(listRegion()).getByRole('button', { name: /OnlyVar/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    let dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(scratchpadInput().value).toBe('Existing');

    // Empty submission on default falls back to default, and empty on non-default becomes ""
    await user.click(within(listRegion()).getByRole('button', { name: /WithDefault/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.clear(within(dialog).getByLabelText('role'));
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(scratchpadInput().value).toBe('Existing\nRole=viewer Note=');
  });

  it('sanitizes HTML and unsafe URLs in substituted scratchpad preview', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Link', body: '{{payload}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Link/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(dialog).getByLabelText('payload'), '<script>alert(1)</script> [bad](javascript:alert(1))');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));

    const preview = within(scratchpadRegion()).getByLabelText('Scratchpad preview');
    await waitFor(() => expect(preview.textContent).toContain('<script>alert(1)</script>'));
    expect(preview.querySelector('script')).toBeNull();
    expect(preview.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('inserts unsaved editor body via Insert into Scratchpad button', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Draft', body: 'Saved {{x}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Draft/ }));
    fireEvent.change(screen.getByLabelText('Markdown body'), { target: { value: 'Unsaved {{y}}' } });
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    expect(within(dialog).queryByLabelText('x')).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('y'), 'value');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));

    expect(scratchpadInput().value).toBe('Unsaved value');
  });

  it('Ctrl/Cmd+Enter inserts selected snippet in scratchpad, notices when none selected, and ignores other inputs', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Quick', body: 'Quick {{item}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    // No snippet selected -> non-blocking notice
    fireEvent.keyDown(scratchpadInput(), { key: 'Enter', ctrlKey: true });
    expect(screen.getByText('Select a snippet first.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Select snippet; Ctrl+Enter in SnippetEditor title input must NOT trigger insertion
    await user.click(within(listRegion()).getByRole('button', { name: /Quick/ }));
    fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Enter', ctrlKey: true });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Cmd+Enter inside Scratchpad textarea triggers insertion
    fireEvent.keyDown(scratchpadInput(), { key: 'Enter', metaKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(dialog).getByLabelText('item'), 'ok');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    expect(scratchpadInput().value).toBe('Quick ok');
  });

  it('plain Copy still copies raw template body with braces intact', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Raw', body: 'Hello {{name:world}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();
    const writeText = setClipboard();

    await user.click(within(listRegion()).getByRole('button', { name: /Raw/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Copy' }));

    expect(writeText).toHaveBeenCalledWith('Hello {{name:world}}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('Escape and Cancel close modal without modifying scratchpad; controls disabled when degraded', async () => {
    const api = createFakeApi({
      snippets: [makeSnippet({ title: 'Template', body: 'Hello {{name}}' })],
      scratchpad: 'Initial',
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Template/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    expect(screen.getByRole('dialog', { name: 'Fill template placeholders' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(scratchpadInput().value).toBe('Initial');

    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(scratchpadInput().value).toBe('Initial');
    expect(api.calls.filter((call) => call.method === 'PUT' && call.url === '/api/scratchpad')).toHaveLength(0);

    // Degraded state disables Insert into Scratchpad
    cleanup();
    createFakeApi({
      snippets: [makeSnippet({ title: 'Degraded', body: 'Body' })],
      degraded: true,
    });
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByText(
          'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.',
        ),
      ).toBeInTheDocument(),
    );
    await user.click(within(listRegion()).getByRole('button', { name: /Degraded/ }));
    expect(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' })).toBeDisabled();
  });

  it('avoids extra newline when scratchpad already ends with newline and splices at index 0', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Line', body: 'NEXT' })],
      scratchpad: 'Line 1\n',
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Line/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    expect(scratchpadInput().value).toBe('Line 1\nNEXT');

    const textarea = scratchpadInput();
    fireEvent.focus(textarea);
    textarea.setSelectionRange(0, 0);
    fireEvent.select(textarea);

    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));
    expect(scratchpadInput().value).toBe('NEXTLine 1\nNEXT');
  });

  it('ignores Ctrl+Enter in search input, focuses first modal input, restores trigger focus on close, and updates save status', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'StatusTest', body: 'Hello {{who}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /StatusTest/ }));
    fireEvent.keyDown(screen.getByLabelText('Search snippets'), { key: 'Enter', ctrlKey: true });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const insertBtn = within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' });
    insertBtn.focus();
    await user.click(insertBtn);

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    const whoInput = within(dialog).getByLabelText('who');
    expect(whoInput).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(insertBtn).toHaveFocus();

    await user.click(insertBtn);
    const reopened = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(reopened).getByLabelText('who'), 'world');
    await user.click(within(reopened).getByRole('button', { name: 'Insert' }));

    await waitFor(() => expect(within(scratchpadRegion()).getByRole('status')).toHaveTextContent('Saved'));
  });

  it('shows Not saved and retries after an autosave failure following template insertion', async () => {
    const api = createFakeApi({
      snippets: [makeSnippet({ title: 'RetrySnippet', body: 'Hello {{name}}' })],
    });
    await renderLoaded();
    const user = userEvent.setup();

    api.setFailure((method, url) =>
      method === 'PUT' && url === '/api/scratchpad' ? { status: 500, body: { error: 'Save failed.' } } : null,
    );

    await user.click(within(listRegion()).getByRole('button', { name: /RetrySnippet/ }));
    await user.click(within(editorRegion()).getByRole('button', { name: 'Insert into Scratchpad' }));

    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(dialog).getByLabelText('name'), 'world');
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));

    expect(scratchpadInput().value).toBe('Hello world');
    await waitFor(() => expect(within(scratchpadRegion()).getByText('Not saved')).toBeInTheDocument(), {
      timeout: 1500,
    });

    api.setFailure(null);
    await user.click(within(scratchpadRegion()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.getScratchpad()).toBe('Hello world'));
    expect(within(scratchpadRegion()).getByText('Saved')).toBeInTheDocument();
  });

  it('preserves Ctrl+Enter cursor splicing across modal focus steal and restores textarea focus on Escape', async () => {
    createFakeApi({
      snippets: [makeSnippet({ title: 'Splice', body: '{{token}}' })],
      scratchpad: 'alpha omega',
    });
    await renderLoaded();
    const user = userEvent.setup();

    await user.click(within(listRegion()).getByRole('button', { name: /Splice/ }));

    const textarea = scratchpadInput();
    textarea.focus();
    textarea.setSelectionRange(6, 11);
    fireEvent.select(textarea);

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    expect(within(dialog).getByLabelText('token')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(textarea).toHaveFocus();

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    const reopened = screen.getByRole('dialog', { name: 'Fill template placeholders' });
    await user.type(within(reopened).getByLabelText('token'), 'beta');
    await user.click(within(reopened).getByRole('button', { name: 'Insert' }));

    expect(scratchpadInput().value).toBe('alpha beta');
  });
});
