import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import type { Snippet } from '../src/api';

const originalFetch = globalThis.fetch;

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

interface Call {
  method: string;
  url: string;
  body: any;
}

interface FailureResult {
  status: number;
  body: unknown;
}

interface FakeApi {
  calls: Call[];
  getScratchpad: () => string;
  setFailure: (handler: ((method: string, url: string) => FailureResult | null) | null) => void;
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

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFakeApi(
  initial: { snippets?: Snippet[]; scratchpad?: string; degraded?: boolean } = {},
): FakeApi {
  const snippets = (initial.snippets ?? []).map((snippet) => ({ ...snippet, tags: [...snippet.tags] }));
  let scratchpad = initial.scratchpad ?? '';
  const calls: Call[] = [];
  let failure: ((method: string, url: string) => FailureResult | null) | null = null;
  const degraded = initial.degraded ?? false;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: any = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url, body });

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
      return response({ snippets });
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

    return response({ error: 'Not found.' }, 404);
  });

  globalThis.fetch = fetchMock as unknown as typeof fetch;

  return {
    calls,
    getScratchpad: () => scratchpad,
    setFailure: (handler) => {
      failure = handler;
    },
  };
}

function setClipboard(impl?: (text: string) => Promise<void>): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(impl ?? (async () => undefined));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function listRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'Snippets' });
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
  setClipboard();
  vi.spyOn(window, 'confirm').mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  localStorage.clear();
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
