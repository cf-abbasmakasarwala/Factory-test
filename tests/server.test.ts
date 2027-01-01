import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApp } from '../server/app';
import { openStore } from '../server/store';
import { MAX_IMPORT_BYTES, MAX_STATE_BYTES } from '../server/validation';

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const MISSING = '99999999-9999-4999-8999-999999999999';

interface TestServer {
  dir: string;
  dataFile: string;
  distDir: string;
  baseUrl: string;
  port: number;
  server: http.Server;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function startServer(options: {
  dataFile?: string;
  distDir?: string;
  setUp?: (dataFile: string) => Promise<void>;
} = {}): Promise<TestServer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-test-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const dataFile = options.dataFile ?? path.join(dir, 'data', 'app-data.json');
  const distDir = options.distDir ?? path.join(dir, 'dist');
  await fs.mkdir(distDir, { recursive: true });
  if (options.setUp) await options.setUp(dataFile);
  const store = await openStore(dataFile);
  const server = http.createServer(createApp({ store, distDir }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address.');
  const port = address.port;
  return { dir, dataFile, distDir, baseUrl: `http://127.0.0.1:${port}`, port, server };
}

interface ApiResponse {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

async function api(
  testServer: TestServer,
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const requestHeaders: Record<string, string> = { ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-type')) {
      requestHeaders['Content-Type'] = 'application/json';
    }
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(`${testServer.baseUrl}${route}`, init);
  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, headers: response.headers };
}

function rawRequest(
  testServer: TestServer,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: testServer.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function snippetInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID1,
    title: 'First snippet',
    body: '# Heading\n\nSome **text**',
    tags: ['work'],
    ...overrides,
  };
}

function exportSnippet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID1,
    title: 'Imported',
    body: 'Imported body',
    tags: ['one'],
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    revision: 1,
    ...overrides,
  };
}

function importDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    nextRevision: 2,
    snippets: [exportSnippet()],
    scratchpad: 'Imported scratchpad',
    ...overrides,
  };
}

describe('server.crud', () => {
  it('creates, reads, edits, pins, deletes and survives reload', async () => {
    const server = await startServer();
    expect((await api(server, 'GET', '/api/snippets')).json).toEqual({ snippets: [] });

    const created = await api(
      server,
      'POST',
      '/api/snippets',
      snippetInput({ title: '  Hello  ', tags: ['work', 'Work', ' '] }),
    );
    expect(created.status).toBe(201);
    expect(created.json.snippet).toMatchObject({
      id: ID1,
      title: 'Hello',
      tags: ['work'],
      pinned: false,
      revision: 1,
    });
    expect(Number.isFinite(Date.parse(created.json.snippet.createdAt))).toBe(true);

    const repeat = await api(server, 'POST', '/api/snippets', snippetInput({ title: 'Hello', tags: ['work'] }));
    expect(repeat.status).toBe(200);
    expect(repeat.json.snippet).toEqual(created.json.snippet);

    const conflict = await api(server, 'POST', '/api/snippets', snippetInput({ title: 'Different' }));
    expect(conflict.status).toBe(409);

    const list = await api(server, 'GET', '/api/snippets');
    expect(list.status).toBe(200);
    expect(list.json.snippets).toHaveLength(1);
    expect(list.json.snippets[0]).toMatchObject({ id: ID1, title: 'Hello', tags: ['work'], pinned: false });

    const detail = await api(server, 'GET', `/api/snippets/${ID1}`);
    expect(detail.status).toBe(200);
    expect(detail.json.snippet.title).toBe('Hello');

    const edited = await api(server, 'PATCH', `/api/snippets/${ID1}`, {
      title: 'Updated',
      body: 'New body',
      tags: ['a', 'b'],
    });
    expect(edited.status).toBe(200);
    expect(edited.json.snippet).toMatchObject({ title: 'Updated', body: 'New body', tags: ['a', 'b'] });
    expect(edited.json.snippet.revision).toBeGreaterThan(created.json.snippet.revision);

    const pinned = await api(server, 'PATCH', `/api/snippets/${ID1}`, { pinned: true });
    expect(pinned.status).toBe(200);
    expect(pinned.json.snippet.pinned).toBe(true);
    expect(pinned.json.snippet.revision).toBe(edited.json.snippet.revision);
    expect(pinned.json.snippet.updatedAt).toBe(edited.json.snippet.updatedAt);

    const reloaded = await startServer({ dataFile: server.dataFile });
    const afterReload = await api(reloaded, 'GET', '/api/snippets');
    expect(afterReload.json.snippets).toHaveLength(1);
    expect(afterReload.json.snippets[0]).toMatchObject({ id: ID1, title: 'Updated', pinned: true });

    const deleted = await api(server, 'DELETE', `/api/snippets/${ID1}`);
    expect(deleted.status).toBe(200);
    expect(deleted.json).toEqual({ ok: true });
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).status).toBe(404);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);
  });
});

describe('server.validation-limits', () => {
  it('rejects empty and whitespace title or body and leaves data unchanged', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const before = await fs.readFile(server.dataFile, 'utf8');

    for (const payload of [
      snippetInput({ id: ID2, title: '' }),
      snippetInput({ id: ID2, title: '   ' }),
      snippetInput({ id: ID2, body: '' }),
      snippetInput({ id: ID2, body: ' \n\t ' }),
    ]) {
      const response = await api(server, 'POST', '/api/snippets', payload);
      expect(response.status).toBe(400);
      expect(typeof response.json.error).toBe('string');
    }

    const patchBad = await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: '   ' });
    expect(patchBad.status).toBe(400);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });

  it('enforces title, body and tag limits and normalises tags', async () => {
    const server = await startServer();

    expect((await api(server, 'POST', '/api/snippets', snippetInput({ title: `  ${'a'.repeat(200)}  ` }))).status).toBe(
      201,
    );
    expect((await api(server, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'a'.repeat(201) }))).status).toBe(
      400,
    );
    expect(
      (await api(server, 'POST', '/api/snippets', snippetInput({ id: ID2, body: 'b'.repeat(100000) }))).status,
    ).toBe(201);
    expect(
      (await api(server, 'POST', '/api/snippets', snippetInput({ id: ID3, body: 'b'.repeat(100001) }))).status,
    ).toBe(400);

    const tags20 = Array.from({ length: 20 }, (_, index) => `tag${index}`);
    expect((await api(server, 'POST', '/api/snippets', snippetInput({ id: ID3, tags: tags20 }))).status).toBe(201);
    expect(
      (await api(server, 'POST', '/api/snippets', snippetInput({ id: MISSING, tags: [...tags20, 'extra'] }))).status,
    ).toBe(400);

    const tag50 = 't'.repeat(50);
    const deduped = await api(
      server,
      'POST',
      '/api/snippets',
      snippetInput({ id: '44444444-4444-4444-8444-444444444444', tags: [tag50, ' alpha ', 'ALPHA', 'beta'] }),
    );
    expect(deduped.status).toBe(201);
    expect(deduped.json.snippet.tags).toEqual([tag50, 'alpha', 'beta']);
    expect(
      (
        await api(
          server,
          'POST',
          '/api/snippets',
          snippetInput({ id: '55555555-5555-4555-8555-555555555555', tags: ['t'.repeat(51)] }),
        )
      ).status,
    ).toBe(400);
  });

  it('rejects invalid ids, field types, unknown fields and invalid JSON unchanged', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const before = await fs.readFile(server.dataFile, 'utf8');

    for (const payload of [
      snippetInput({ id: 'not-a-uuid' }),
      snippetInput({ id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }),
      snippetInput({ id: ID2, title: 42 }),
      snippetInput({ id: ID2, body: ['x'] }),
      snippetInput({ id: ID2, tags: 'work' }),
      snippetInput({ id: ID2, tags: [42] }),
      snippetInput({ id: ID2, pinned: 'yes' }),
      snippetInput({ id: ID2, title: 'New', extra: true }),
    ]) {
      expect((await api(server, 'POST', '/api/snippets', payload)).status).toBe(400);
    }

    expect((await api(server, 'POST', '/api/snippets', '{invalid')).status).toBe(400);
    expect((await api(server, 'PATCH', `/api/snippets/${ID1}`, { body: 7 })).status).toBe(400);
    expect((await api(server, 'PATCH', `/api/snippets/${ID1}`, { unknown: 1 })).status).toBe(400);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: 123 })).status).toBe(400);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });

  it('counts title, body and tag limits in Unicode code points', async () => {
    const server = await startServer();
    const emoji = '😀';

    const atLimit = await api(
      server,
      'POST',
      '/api/snippets',
      snippetInput({
        title: emoji.repeat(200),
        body: 'b'.repeat(100000),
        tags: [emoji.repeat(50)],
      }),
    );
    expect(atLimit.status).toBe(201);

    const overTitle = await api(
      server,
      'POST',
      '/api/snippets',
      snippetInput({ id: ID2, title: emoji.repeat(201) }),
    );
    expect(overTitle.status).toBe(400);

    const overTag = await api(
      server,
      'POST',
      '/api/snippets',
      snippetInput({ id: ID3, tags: [emoji.repeat(51)] }),
    );
    expect(overTag.status).toBe(400);
  });
});

describe('server.not-found-404', () => {
  it('returns 404 for unknown ids without changing data', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const before = await fs.readFile(server.dataFile, 'utf8');

    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const response = await api(
        server,
        method,
        `/api/snippets/${MISSING}`,
        method === 'PATCH' ? { title: 'Nope' } : undefined,
      );
      expect(response.status).toBe(404);
      expect(typeof response.json.error).toBe('string');
    }
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });
});

describe('server.ordering', () => {
  it('orders pinned first then revision descending and pin-only changes do not reorder', async () => {
    const server = await startServer();
    const a = (await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'A' }))).json.snippet;
    const b = (await api(server, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'B' }))).json.snippet;

    expect((await api(server, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id)).toEqual([ID2, ID1]);

    const pinnedA = (await api(server, 'PATCH', `/api/snippets/${ID1}`, { pinned: true })).json.snippet;
    expect(pinnedA.revision).toBe(a.revision);
    expect(pinnedA.updatedAt).toBe(a.updatedAt);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id)).toEqual([ID1, ID2]);

    const fullOnlyPin = await api(server, 'PATCH', `/api/snippets/${ID1}`, {
      title: 'A',
      body: snippetInput().body,
      tags: ['work'],
      pinned: false,
    });
    expect(fullOnlyPin.status).toBe(200);
    expect(fullOnlyPin.json.snippet.revision).toBe(a.revision);
    expect(fullOnlyPin.json.snippet.updatedAt).toBe(a.updatedAt);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id)).toEqual([ID2, ID1]);

    const unchanged = await api(server, 'PATCH', `/api/snippets/${ID2}`, {
      title: 'B',
      body: snippetInput().body,
      tags: ['work'],
    });
    expect(unchanged.json.snippet.revision).toBe(b.revision);
    expect(unchanged.json.snippet.updatedAt).toBe(b.updatedAt);

    const editA = await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: 'A edited' });
    expect(editA.json.snippet.revision).toBe(3);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id)).toEqual([ID1, ID2]);

    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID3, title: 'C' }));
    await api(server, 'PATCH', `/api/snippets/${ID2}`, { pinned: true });
    const ordered = (await api(server, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id);
    expect(ordered).toEqual([ID2, ID3, ID1]);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/snippets')).json.snippets.map((s: any) => s.id)).toEqual(ordered);
  });
});

describe('server.scratchpad', () => {
  it('stores exact content, empty string, large content, and rejects over-cap writes unchanged', async () => {
    const server = await startServer();
    expect((await api(server, 'GET', '/api/scratchpad')).json).toEqual({ content: '' });

    await api(server, 'POST', '/api/snippets', snippetInput());
    const text = 'line one\nline two\n\n- item\n';
    expect((await api(server, 'PUT', '/api/scratchpad', { content: text })).status).toBe(200);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe(text);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toHaveLength(1);

    expect((await api(server, 'PUT', '/api/scratchpad', { content: '' })).status).toBe(200);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('');

    const large = 'x'.repeat(150000);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: large })).status).toBe(200);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe(large);

    const over = 'y'.repeat(MAX_STATE_BYTES + 1);
    const rejected = await api(server, 'PUT', '/api/scratchpad', { content: over });
    expect(rejected.status).toBe(413);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe(large);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/scratchpad')).json.content).toBe(large);
  });
});

describe('server.export-import-validation', () => {
  it('exports the contract shape and imports into empty and existing stores', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    await api(server, 'PUT', '/api/scratchpad', { content: 'scratch\n' });

    const exported = await api(server, 'GET', '/api/export');
    expect(exported.status).toBe(200);
    expect(exported.json.version).toBe(1);
    expect(Number.isFinite(Date.parse(exported.json.exportedAt))).toBe(true);
    expect(exported.json.nextRevision).toBe(2);
    expect(exported.json.snippets[0]).toMatchObject({ id: ID1, title: 'First snippet', revision: 1 });
    expect(exported.json.scratchpad).toBe('scratch\n');

    const empty = await startServer();
    expect((await api(empty, 'POST', '/api/import', exported.json)).status).toBe(200);
    expect((await api(empty, 'GET', '/api/snippets')).json.snippets[0].id).toBe(ID1);
    expect((await api(empty, 'GET', '/api/scratchpad')).json.content).toBe('scratch\n');

    const existing = await startServer();
    await api(existing, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'Old' }));
    await api(existing, 'PUT', '/api/scratchpad', { content: 'old' });
    const replacement = await api(
      existing,
      'POST',
      '/api/import',
      importDoc({ exportedAt: '2026-02-01T10:00:00.000Z' }),
    );
    expect(replacement.status).toBe(200);
    const list = await api(existing, 'GET', '/api/snippets');
    expect(list.json.snippets.map((s: any) => s.id)).toEqual([ID1]);
    expect((await api(existing, 'GET', '/api/scratchpad')).json.content).toBe('Imported scratchpad');

    expect((await api(existing, 'POST', '/api/import', importDoc({ version: 2 }))).status).toBe(400);
  });

  it('rejects invalid documents and oversized payloads without changing data', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const before = await fs.readFile(server.dataFile, 'utf8');

    const invalidCases: unknown[] = [
      'not json',
      { ...importDoc(), extra: true },
      { version: 1, nextRevision: 2, snippets: [exportSnippet()] },
      { ...importDoc(), nextRevision: 0 },
      { ...importDoc(), nextRevision: 1 },
      importDoc({ nextRevision: 1e30 }),
      importDoc({ exportedAt: 'not-a-date' }),
      importDoc({ snippets: [exportSnippet({ revision: 1e30 })] }),
      importDoc({ snippets: [exportSnippet({ createdAt: 'bad-date' })] }),
      importDoc({
        snippets: [exportSnippet(), exportSnippet({ revision: 2 })],
        nextRevision: 3,
      }),
      importDoc({
        snippets: [exportSnippet(), exportSnippet({ id: ID2 })],
        nextRevision: 3,
      }),
      importDoc({ snippets: [exportSnippet({ tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })] }),
      importDoc({ snippets: [exportSnippet({ tags: ['t'.repeat(51)] })] }),
      importDoc({ snippets: [{ ...exportSnippet(), extra: true }] }),
      importDoc({ snippets: [{ ...exportSnippet(), title: '   ' }] }),
      importDoc({ scratchpad: 42 }),
    ];

    for (const payload of invalidCases) {
      const response = await api(
        server,
        'POST',
        '/api/import',
        typeof payload === 'string' ? payload : payload,
      );
      expect(response.status).toBe(400);
    }

    const rawInvalid = await api(server, 'POST', '/api/import', '{bad json');
    expect(rawInvalid.status).toBe(400);

    const hugePayload = JSON.stringify({
      version: 1,
      nextRevision: 1,
      snippets: [],
      scratchpad: 'x'.repeat(MAX_IMPORT_BYTES),
    });
    const huge = await api(server, 'POST', '/api/import', hugePayload);
    expect(huge.status).toBe(413);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });

  it('normalises offset import timestamps to UTC and rejects non-ISO exportedAt', async () => {
    const server = await startServer();
    const imported = await api(
      server,
      'POST',
      '/api/import',
      importDoc({
        exportedAt: '2026-02-01T10:00:00.000Z',
        snippets: [
          exportSnippet({
            createdAt: '2026-01-01T05:30:00+05:30',
            updatedAt: '2026-01-02T00:00:00.000Z',
          }),
        ],
      }),
    );
    expect(imported.status).toBe(200);
    const detail = await api(server, 'GET', `/api/snippets/${ID1}`);
    expect(detail.json.snippet.createdAt).toBe('2026-01-01T00:00:00.000Z');

    const before = await fs.readFile(server.dataFile, 'utf8');
    for (const exportedAt of [
      'January 1, 2026',
      '2026/01/01 10:00:00',
      '2026-02-30T10:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T10:00:00+24:00',
    ]) {
      const rejected = await api(server, 'POST', '/api/import', importDoc({ exportedAt }));
      expect(rejected.status).toBe(400);
    }
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });
});

describe('server.revision-bounds', () => {
  it('keeps the stored data readable after a create near the safe-integer revision limit', async () => {
    const server = await startServer();
    const nearMax = Number.MAX_SAFE_INTEGER - 1;
    const imported = await api(
      server,
      'POST',
      '/api/import',
      importDoc({ nextRevision: nearMax, snippets: [] }),
    );
    expect(imported.status).toBe(200);
    const created = await api(server, 'POST', '/api/snippets', snippetInput());
    expect(created.status).toBe(400);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/status')).json).toEqual({ ok: true });
  });

  it('keeps the stored data readable after an edit near the safe-integer revision limit', async () => {
    const server = await startServer();
    const nearMax = Number.MAX_SAFE_INTEGER - 1;
    const imported = await api(
      server,
      'POST',
      '/api/import',
      importDoc({
        nextRevision: nearMax,
        snippets: [exportSnippet({ revision: nearMax - 1 })],
      }),
    );
    expect(imported.status).toBe(200);
    const before = await api(server, 'GET', `/api/snippets/${ID1}`);
    const edited = await api(server, 'PATCH', `/api/snippets/${ID1}`, {
      title: 'Edited at boundary',
    });
    expect(edited.status).toBe(400);
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).json).toEqual(before.json);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/status')).json).toEqual({ ok: true });
  });

  it('keeps the stored data readable after a merge create near the safe-integer revision limit', async () => {
    const server = await startServer();
    const nearMax = Number.MAX_SAFE_INTEGER - 1;
    const imported = await api(
      server,
      'POST',
      '/api/import',
      importDoc({ nextRevision: nearMax, snippets: [] }),
    );
    expect(imported.status).toBe(200);

    const merged = await api(
      server,
      'POST',
      '/api/import?mode=merge',
      importDoc({ snippets: [exportSnippet({ id: ID1, revision: 1 })] }),
    );
    expect(merged.status).toBe(400);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/status')).json).toEqual({ ok: true });
  });

  it('keeps the stored data readable after a merge update near the safe-integer revision limit', async () => {
    const server = await startServer();
    const nearMax = Number.MAX_SAFE_INTEGER - 1;
    const imported = await api(
      server,
      'POST',
      '/api/import',
      importDoc({
        nextRevision: nearMax,
        snippets: [
          exportSnippet({
            id: ID1,
            revision: nearMax - 1,
            updatedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      }),
    );
    expect(imported.status).toBe(200);

    const before = await api(server, 'GET', `/api/snippets/${ID1}`);
    const merged = await api(
      server,
      'POST',
      '/api/import?mode=merge',
      importDoc({
        snippets: [
          exportSnippet({
            id: ID1,
            title: 'Updated via merge at boundary',
            revision: 1,
            updatedAt: '2026-01-02T00:00:00.000Z',
          }),
        ],
      }),
    );
    expect(merged.status).toBe(400);
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).json).toEqual(before.json);

    const reloaded = await startServer({ dataFile: server.dataFile });
    expect((await api(reloaded, 'GET', '/api/status')).json).toEqual({ ok: true });
  });
});

describe('server.export-cap-roundtrip', () => {
  it('caps stored state at 5 MiB and round-trips the largest export', async () => {
    const server = await startServer();
    const initialExport = (await api(server, 'GET', '/api/export')).json;
    const overhead = Buffer.byteLength(
      JSON.stringify({
        version: 1,
        exportedAt: initialExport.exportedAt,
        nextRevision: 1,
        snippets: [],
        scratchpad: '',
      }),
      'utf8',
    );
    const maxScratchpad = MAX_STATE_BYTES - overhead;

    const filled = await api(server, 'PUT', '/api/scratchpad', { content: 'x'.repeat(maxScratchpad) });
    expect(filled.status).toBe(200);

    const over = await api(server, 'PUT', '/api/scratchpad', { content: 'x'.repeat(maxScratchpad + 1) });
    expect(over.status).toBe(413);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content.length).toBe(maxScratchpad);

    const createOver = await api(server, 'POST', '/api/snippets', snippetInput());
    expect(createOver.status).toBe(413);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);

    const exportResponse = await api(server, 'GET', '/api/export');
    expect(exportResponse.status).toBe(200);
    expect(Buffer.byteLength(exportResponse.text, 'utf8')).toBeLessThanOrEqual(MAX_STATE_BYTES);

    const fresh = await startServer();
    const imported = await api(fresh, 'POST', '/api/import', exportResponse.text);
    expect(imported.status).toBe(200);
    expect((await api(fresh, 'GET', '/api/scratchpad')).json.content.length).toBe(maxScratchpad);
    expect((await api(fresh, 'GET', '/api/snippets')).json.snippets).toEqual([]);
  });
});

describe('server.imported-ids', () => {
  it('rejects unsafe imported ids and accepts a canonical UUID', async () => {
    const server = await startServer();
    const unsafeIds = [
      '11111111-1111-4111-8111-11111111111/',
      '11111111-1111-4111-8111-11111111111?',
      '11111111-1111-4111-8111-11111111111#',
      '11111111-1111-4111-8111-11111111111%',
      'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      'not-a-uuid',
      `${ID1}0`,
    ];
    for (const id of unsafeIds) {
      const response = await api(server, 'POST', '/api/import', importDoc({ snippets: [exportSnippet({ id })] }));
      expect(response.status).toBe(400);
    }
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);

    const accepted = await api(server, 'POST', '/api/import', importDoc({ snippets: [exportSnippet({ id: ID1 })] }));
    expect(accepted.status).toBe(200);
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).status).toBe(200);
    expect((await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: 'Changed' })).json.snippet.title).toBe(
      'Changed',
    );
    expect((await api(server, 'DELETE', `/api/snippets/${ID1}`)).status).toBe(200);
  });
});

describe('server.corruption-degraded', () => {
  it('starts degraded for invalid JSON and never overwrites the file', async () => {
    const server = await startServer({
      setUp: async (dataFile) => {
        await fs.mkdir(path.dirname(dataFile), { recursive: true });
        await fs.writeFile(dataFile, '{not valid json', 'utf8');
        await fs.writeFile(path.join(path.dirname(dataFile), 'other.txt'), 'keep me', 'utf8');
      },
    });
    const beforeBytes = await fs.readFile(server.dataFile);
    const beforeStat = await fs.stat(server.dataFile);

    expect((await api(server, 'GET', '/api/status')).json).toEqual({
      ok: false,
      storageError: 'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.',
    });
    expect((await api(server, 'GET', '/api/snippets')).json).toEqual({ snippets: [] });
    expect((await api(server, 'GET', '/api/scratchpad')).json).toEqual({ content: '' });
    expect((await api(server, 'POST', '/api/snippets', snippetInput())).status).toBe(503);
    expect((await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: 'x' })).status).toBe(503);
    expect((await api(server, 'DELETE', `/api/snippets/${ID1}`)).status).toBe(503);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: 'x' })).status).toBe(503);
    expect((await api(server, 'POST', '/api/import', importDoc())).status).toBe(503);
    expect((await api(server, 'GET', '/api/export')).status).toBe(503);

    expect(await fs.readFile(server.dataFile)).toEqual(beforeBytes);
    expect((await fs.stat(server.dataFile)).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(await fs.readFile(path.join(path.dirname(server.dataFile), 'other.txt'), 'utf8')).toBe('keep me');
  });

  it('starts degraded for invalid schema', async () => {
    const server = await startServer({
      setUp: async (dataFile) => {
        await fs.mkdir(path.dirname(dataFile), { recursive: true });
        await fs.writeFile(dataFile, JSON.stringify({ version: 1, nextRevision: 1, snippets: [] }), 'utf8');
      },
    });
    const before = await fs.readFile(server.dataFile, 'utf8');
    expect((await api(server, 'GET', '/api/status')).json.ok).toBe(false);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: 'x' })).status).toBe(503);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(before);
  });

  it('starts degraded when DATA_FILE is a directory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-test-dir-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'data-as-dir');
    await fs.mkdir(dataDir, { recursive: true });
    const server = await startServer({ dataFile: dataDir });
    expect((await api(server, 'GET', '/api/status')).json.ok).toBe(false);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: 'x' })).status).toBe(503);
    expect((await api(server, 'GET', '/api/export')).status).toBe(503);
    expect((await fs.stat(dataDir)).isDirectory()).toBe(true);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'starts degraded for an unreadable file',
    async () => {
      const expected = JSON.stringify({ version: 1, nextRevision: 1, snippets: [], scratchpad: '' });
      const server = await startServer({
        setUp: async (dataFile) => {
          await fs.mkdir(path.dirname(dataFile), { recursive: true });
          await fs.writeFile(dataFile, expected);
          await fs.chmod(dataFile, 0o000);
        },
      });
      try {
        expect((await api(server, 'GET', '/api/status')).json.ok).toBe(false);
        expect((await api(server, 'PUT', '/api/scratchpad', { content: 'x' })).status).toBe(503);
      } finally {
        await fs.chmod(server.dataFile, 0o600);
      }
      expect(await fs.readFile(server.dataFile, 'utf8')).toBe(expected);
    },
  );
});

describe('server.data-dir', () => {
  it('creates missing nested parent directories on first save', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-test-nested-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataFile = path.join(dir, 'nested', 'deeper', 'app-data.json');
    const server = await startServer({ dataFile });
    expect((await api(server, 'GET', '/api/status')).json).toEqual({ ok: true });
    expect((await api(server, 'POST', '/api/snippets', snippetInput())).status).toBe(201);
    expect((await fs.stat(dataFile)).isFile()).toBe(true);
    const reloaded = await startServer({ dataFile });
    expect((await api(reloaded, 'GET', '/api/snippets')).json.snippets[0].id).toBe(ID1);
  });
});

describe('server.write-failure-cleanup', () => {
  it('unlinks the temp file and keeps committed state when rename fails', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const dataDir = path.dirname(server.dataFile);

    await fs.unlink(server.dataFile);
    await fs.mkdir(server.dataFile);
    await fs.writeFile(path.join(server.dataFile, 'blocker'), 'x');

    const failed = await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: 'Should fail' });
    expect([500, 503]).toContain(failed.status);
    const tempFiles = (await fs.readdir(dataDir)).filter((name) => name.endsWith('.tmp'));
    expect(tempFiles).toEqual([]);
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).json.snippet.title).toBe('First snippet');

    await fs.rm(server.dataFile, { recursive: true, force: true });
    const succeeded = await api(server, 'PATCH', `/api/snippets/${ID1}`, { title: 'After fix' });
    expect(succeeded.status).toBe(200);
    expect(succeeded.json.snippet.title).toBe('After fix');
  });
});

describe('server.concurrency-atomic', () => {
  it('serialises parallel tab writes and leaves a valid file with no temp files', async () => {
    const server = await startServer();
    const ids = Array.from({ length: 8 }, (_, index) => `${String(index + 1).repeat(8)}-${String(index + 1).repeat(4)}-4${String(index + 1).repeat(3)}-8${String(index + 1).repeat(3)}-${String(index + 1).repeat(12)}`);
    const created = await Promise.all(
      ids.map((id, index) => api(server, 'POST', '/api/snippets', snippetInput({ id, title: `S${index}` }))),
    );
    expect(created.every((response) => response.status === 201)).toBe(true);

    const writes = await Promise.all([
      ...ids.slice(0, 4).map((id, index) =>
        api(server, 'PATCH', `/api/snippets/${id}`, { title: `Edited ${index}` }),
      ),
      ...ids.slice(4, 6).map((id) => api(server, 'PATCH', `/api/snippets/${id}`, { pinned: true })),
      api(server, 'DELETE', `/api/snippets/${ids[7]}`),
      api(server, 'PUT', '/api/scratchpad', { content: 'tab one' }),
      api(server, 'PUT', '/api/scratchpad', { content: 'tab two' }),
    ]);
    expect(writes.every((response) => response.status === 200)).toBe(true);

    const parsed = JSON.parse(await fs.readFile(server.dataFile, 'utf8'));
    const list = (await api(server, 'GET', '/api/snippets')).json.snippets;
    const scratchpad = (await api(server, 'GET', '/api/scratchpad')).json.content;
    expect(parsed.snippets).toHaveLength(list.length);
    expect(parsed.scratchpad).toBe(scratchpad);
    expect(['tab one', 'tab two']).toContain(scratchpad);
    expect(list).toHaveLength(7);
    for (const snippet of list) {
      const detail = await api(server, 'GET', `/api/snippets/${snippet.id}`);
      expect(detail.status).toBe(200);
      expect(detail.json.snippet).toEqual(snippet);
    }
    const tempFiles = (await fs.readdir(path.dirname(server.dataFile))).filter((name) => name.endsWith('.tmp'));
    expect(tempFiles).toEqual([]);
  });
});

describe('server.security-boundaries', () => {
  it('enforces host, origin, content type, no CORS and safe static paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-test-static-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const distDir = path.join(dir, 'dist');
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(path.join(distDir, 'index.html'), 'INDEX', 'utf8');
    await fs.writeFile(path.join(distDir, 'app.js'), 'console.log(1)', 'utf8');
    await fs.writeFile(path.join(dir, 'secret.txt'), 'TOP SECRET', 'utf8');

    const server = await startServer({ distDir });

    expect((await rawRequest(server, { path: '/api/snippets', headers: { Host: 'evil.example' } })).status).toBe(403);
    expect(
      (await rawRequest(server, { path: '/api/snippets', headers: { Host: `localhost:${server.port}` } })).status,
    ).toBe(200);
    expect(
      (await rawRequest(server, { path: '/api/snippets', headers: { Host: `127.0.0.1:${server.port}` } })).status,
    ).toBe(200);

    expect(
      (
        await rawRequest(server, {
          path: '/api/snippets',
          headers: { Host: `127.0.0.1:${server.port}`, Origin: 'http://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await rawRequest(server, {
          path: '/api/snippets',
          headers: { Host: `127.0.0.1:${server.port}`, Origin: `http://127.0.0.1:${server.port}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rawRequest(server, {
          path: '/api/snippets',
          headers: { Host: `localhost:${server.port}`, Origin: `http://localhost:${server.port}` },
        })
      ).status,
    ).toBe(200);

    const wrongType = await api(server, 'POST', '/api/snippets', JSON.stringify(snippetInput()), {
      'Content-Type': 'text/plain',
    });
    expect(wrongType.status).toBe(415);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);

    const withCharset = await api(server, 'POST', '/api/snippets', JSON.stringify(snippetInput()), {
      'Content-Type': 'application/json; charset=utf-8',
    });
    expect(withCharset.status).toBe(201);

    const normal = await api(server, 'GET', '/api/snippets');
    for (const [name] of normal.headers.entries()) {
      expect(name.toLowerCase().startsWith('access-control-')).toBe(false);
    }
    for (const responseHeaders of [normal.headers, (await rawRequest(server, { path: '/' })).headers]) {
      const getHeader = (name: string): string | null | undefined =>
        typeof (responseHeaders as Headers).get === 'function'
          ? (responseHeaders as Headers).get(name)
          : (responseHeaders as http.IncomingHttpHeaders)[name]?.toString();
      expect(getHeader('content-security-policy')).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'",
      );
      expect(getHeader('x-content-type-options')).toBe('nosniff');
      expect(getHeader('x-frame-options')).toBe('DENY');
      expect(getHeader('referrer-policy')).toBe('no-referrer');
    }
    const optionsResponse = await rawRequest(server, {
      method: 'OPTIONS',
      path: '/api/snippets',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
      },
    });
    expect(optionsResponse.headers['access-control-allow-origin']).toBeUndefined();

    const root = await rawRequest(server, { path: '/' });
    expect(root.status).toBe(200);
    expect(root.text).toBe('INDEX');

    for (const traversalPath of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/%2e%2e%2fsecret.txt',
      '/%5c..%5csecret.txt',
      '/..%5csecret.txt',
      '/index.html%00.js',
      '/%2fetc/passwd',
    ]) {
      const response = await rawRequest(server, { path: traversalPath });
      expect(response.status).toBe(404);
      expect(response.text).not.toContain('TOP SECRET');
    }

    expect((await api(server, 'GET', '/api/unknown')).status).toBe(404);
  });
});

describe('server.import-preview-and-merge', () => {
  it('previews replace and merge imports without mutating store or disk', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Local', body: 'Local body', tags: ['a'] }));
    await api(server, 'PUT', '/api/scratchpad', { content: 'Local scratchpad' });
    const beforeDisk = await fs.readFile(server.dataFile, 'utf8');

    const incoming = importDoc({
      nextRevision: 5,
      snippets: [
        exportSnippet({ id: ID1, title: 'Updated', body: 'New body', tags: ['a'], updatedAt: '2099-01-01T00:00:00.000Z', revision: 1 }),
        exportSnippet({ id: ID2, title: 'Added', body: 'Added body', tags: ['b'], revision: 2 }),
      ],
      scratchpad: 'Incoming scratchpad',
    });

    const previewMerge = await api(server, 'POST', '/api/import/preview?mode=merge&scratchpadPolicy=append', incoming);
    expect(previewMerge.status).toBe(200);
    expect(previewMerge.json).toMatchObject({
      valid: true,
      creates: 1,
      updates: 1,
      skipped: 0,
      conflicts: [],
    });
    expect(typeof previewMerge.json.estimatedBytes).toBe('number');
    expect(previewMerge.json.estimatedBytes).toBeGreaterThan(0);

    const previewReplace = await api(server, 'POST', '/api/import/preview?mode=replace', incoming);
    expect(previewReplace.status).toBe(200);
    expect(previewReplace.json).toMatchObject({
      valid: true,
      creates: 1,
      updates: 1,
      skipped: 0,
      conflicts: [],
    });

    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toHaveLength(1);
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Local scratchpad');

    const badPreview = await api(server, 'POST', '/api/import/preview?mode=invalid', incoming);
    expect(badPreview.status).toBe(400);
    const wrongTypePreview = await api(server, 'POST', '/api/import/preview', JSON.stringify(incoming), {
      'Content-Type': 'text/plain',
    });
    expect(wrongTypePreview.status).toBe(415);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);
  });

  it('merges snippets deterministically: creates, skips, updates, conflicts, and intra-file duplicates', async () => {
    const server = await startServer();
    // Create 3 local snippets
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Same', body: 'Same body', tags: ['t1'] }));
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'Old local', body: 'Old body', tags: ['t2'] }));
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID3, title: 'Newer local', body: 'Local wins', tags: ['t3'] }));

    const local2 = (await api(server, 'GET', `/api/snippets/${ID2}`)).json.snippet;
    const local3 = (await api(server, 'GET', `/api/snippets/${ID3}`)).json.snippet;
    const id4 = '44444444-4444-4444-8444-444444444444';

    const incoming = importDoc({
      nextRevision: 10,
      snippets: [
        // Identical content -> skipped (even if incoming updatedAt differs)
        exportSnippet({ id: ID1, title: 'Same', body: 'Same body', tags: ['t1'], pinned: false, revision: 1 }),
        // Differing content & strictly newer updatedAt -> updated with fresh local revision
        exportSnippet({ id: ID2, title: 'Updated title', body: 'Updated body', tags: ['t2'], updatedAt: '2099-01-01T00:00:00.000Z', revision: 1 }),
        // Differing content & older or equal updatedAt -> conflict, local untouched
        exportSnippet({ id: ID3, title: 'Stale incoming', body: 'Stale body', tags: ['t3'], updatedAt: local3.updatedAt, revision: 2 }),
        // New ID -> created with fresh local revision
        exportSnippet({ id: id4, title: 'Brand new', body: 'New body', tags: ['t4'], revision: 2 }),
        // Intra-file duplicate ID -> first wins, second listed in conflicts
        exportSnippet({ id: id4, title: 'Duplicate new', body: 'Dup body', tags: ['t4'], revision: 3 }),
      ],
      scratchpad: 'Ignored in keep',
    });

    const merged = await api(server, 'POST', '/api/import?mode=merge', incoming);
    expect(merged.status).toBe(200);
    expect(merged.json).toMatchObject({
      ok: true,
      creates: 1,
      updates: 1,
      skipped: 1,
    });
    expect(merged.json.conflicts).toHaveLength(2);
    expect(merged.json.conflicts.map((c: any) => c.id)).toEqual([ID3, id4]);

    const after1 = (await api(server, 'GET', `/api/snippets/${ID1}`)).json.snippet;
    expect(after1.revision).toBe(1);
    const after2 = (await api(server, 'GET', `/api/snippets/${ID2}`)).json.snippet;
    expect(after2.title).toBe('Updated title');
    expect(after2.revision).toBeGreaterThan(local2.revision);
    const after3 = (await api(server, 'GET', `/api/snippets/${ID3}`)).json.snippet;
    expect(after3).toEqual(local3);
    const after4 = (await api(server, 'GET', `/api/snippets/${id4}`)).json.snippet;
    expect(after4.title).toBe('Brand new');
    expect(after4.revision).toBeGreaterThan(after2.revision);
  });

  it('applies scratchpadPolicy keep, replace, and append in merge mode', async () => {
    const server = await startServer();
    await api(server, 'PUT', '/api/scratchpad', { content: 'Existing' });

    // Default (keep)
    await api(server, 'POST', '/api/import?mode=merge', importDoc({ snippets: [], scratchpad: 'New' }));
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Existing');

    // Append non-empty + non-empty -> joined with \n\n
    await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=append', importDoc({ snippets: [], scratchpad: 'Appended' }));
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Existing\n\nAppended');

    // Append empty imported -> leaves existing unchanged
    await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=append', importDoc({ snippets: [], scratchpad: '' }));
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Existing\n\nAppended');

    // Replace with empty -> clears scratchpad
    await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=replace', importDoc({ snippets: [], scratchpad: '' }));
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('');

    // Append non-empty into empty existing -> uses imported unchanged
    await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=append', importDoc({ snippets: [], scratchpad: 'Only imported' }));
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Only imported');
  });

  it('rejects prototype pollution keys and excessive JSON nesting on import and preview without mutating state', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput());
    const beforeDisk = await fs.readFile(server.dataFile, 'utf8');

    const protoPayload = '{"version":1,"nextRevision":2,"snippets":[],"scratchpad":"","__proto__":{"polluted":true}}';
    const constructorPayload = '{"version":1,"nextRevision":2,"snippets":[],"scratchpad":"","constructor":{"x":1}}';
    const prototypePayload = '{"version":1,"nextRevision":2,"snippets":[],"scratchpad":"","prototype":{"x":1}}';

    for (const payload of [protoPayload, constructorPayload, prototypePayload]) {
      expect((await api(server, 'POST', '/api/import', payload)).status).toBe(400);
      expect((await api(server, 'POST', '/api/import/preview', payload)).status).toBe(400);
    }

    let deep: unknown = 'leaf';
    for (let i = 0; i < 20; i += 1) {
      deep = { nested: deep };
    }
    const deepPayload = JSON.stringify({ version: 1, nextRevision: 2, snippets: [], scratchpad: '', extra: deep });
    expect((await api(server, 'POST', '/api/import', deepPayload)).status).toBe(400);
    expect((await api(server, 'POST', '/api/import/preview', deepPayload)).status).toBe(400);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);
  });

  it('rolls back cleanly when merge exceeds MAX_STATE_BYTES (5 MiB)', async () => {
    const server = await startServer();
    const bigScratchpad = 'a'.repeat(MAX_STATE_BYTES - 1024);
    expect((await api(server, 'PUT', '/api/scratchpad', { content: bigScratchpad })).status).toBe(200);
    const beforeDisk = await fs.readFile(server.dataFile, 'utf8');

    const overflowDoc = importDoc({
      snippets: [exportSnippet({ id: ID2, body: 'b'.repeat(2048) })],
      scratchpad: 'c'.repeat(2048),
    });

    const previewOver = await api(server, 'POST', '/api/import/preview?mode=merge&scratchpadPolicy=append', overflowDoc);
    expect(previewOver.status).toBe(413);

    const mergeOver = await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=append', overflowDoc);
    expect(mergeOver.status).toBe(413);

    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);
    expect((await api(server, 'GET', '/api/snippets')).json.snippets).toEqual([]);
  });

  it('filters GET /api/export by ?tag= case-insensitively and rejects blank or repeated tag params', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Work 1', tags: ['Work', 'urgent'] }));
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'Personal', tags: ['personal', 'work-ish'] }));
    await api(server, 'PUT', '/api/scratchpad', { content: 'Full scratchpad' });

    const filtered = await api(server, 'GET', '/api/export?tag=%20work%20');
    expect(filtered.status).toBe(200);
    expect(filtered.json.version).toBe(1);
    expect(filtered.json.scratchpad).toBe('Full scratchpad');
    expect(filtered.json.snippets.map((s: any) => s.id)).toEqual([ID1]);
    expect(filtered.json.nextRevision).toBeGreaterThan(filtered.json.snippets[0].revision);

    const emptyMatch = await api(server, 'GET', '/api/export?tag=nonexistent');
    expect(emptyMatch.status).toBe(200);
    expect(emptyMatch.json.snippets).toEqual([]);
    expect(emptyMatch.json.scratchpad).toBe('Full scratchpad');
    expect(emptyMatch.json.nextRevision).toBeGreaterThanOrEqual(1);

    expect((await api(server, 'GET', '/api/export?tag=')).status).toBe(400);
    expect((await api(server, 'GET', '/api/export?tag=%20%20')).status).toBe(400);
    expect((await api(server, 'GET', '/api/export?tag=work&tag=urgent')).status).toBe(400);
  });

  it('supports wrapper envelope, rejects conflicting or repeated mode/policy params, and enforces 503 when degraded', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Local', body: 'Local body' }));
    await api(server, 'PUT', '/api/scratchpad', { content: 'Local pad' });
    const beforeDisk = await fs.readFile(server.dataFile, 'utf8');

    const doc = importDoc({
      snippets: [exportSnippet({ id: ID2, title: 'Wrapped', body: 'Wrapped body', revision: 1 })],
      scratchpad: 'Wrapped pad',
    });

    // Conflicting query vs wrapper body -> 400 without mutating state
    const conflictMode = await api(server, 'POST', '/api/import/preview?mode=replace', {
      mode: 'merge',
      document: doc,
    });
    expect(conflictMode.status).toBe(400);

    const conflictPolicy = await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=keep', {
      mode: 'merge',
      scratchpadPolicy: 'append',
      document: doc,
    });
    expect(conflictPolicy.status).toBe(400);

    // Repeated mode / scratchpadPolicy query params -> 400
    expect((await api(server, 'POST', '/api/import/preview?mode=merge&mode=replace', doc)).status).toBe(400);
    expect(
      (await api(server, 'POST', '/api/import?mode=merge&scratchpadPolicy=keep&scratchpadPolicy=append', doc)).status,
    ).toBe(400);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);

    // Valid wrapper envelope works for both preview and import
    const wrappedPreview = await api(server, 'POST', '/api/import/preview', {
      mode: 'merge',
      scratchpadPolicy: 'append',
      document: doc,
    });
    expect(wrappedPreview.status).toBe(200);
    expect(wrappedPreview.json).toMatchObject({ valid: true, creates: 1, updates: 0, skipped: 0, conflicts: [] });

    const wrappedImport = await api(server, 'POST', '/api/import', {
      mode: 'merge',
      scratchpadPolicy: 'append',
      document: doc,
    });
    expect(wrappedImport.status).toBe(200);
    expect(wrappedImport.json).toMatchObject({ ok: true, creates: 1 });
    expect((await api(server, 'GET', '/api/scratchpad')).json.content).toBe('Local pad\n\nWrapped pad');

    // Degraded store returns 503 on preview, import, and tag-filtered export
    const degradedServer = await startServer({
      setUp: async (dataFile) => {
        await fs.mkdir(path.dirname(dataFile), { recursive: true });
        await fs.writeFile(dataFile, '{corrupt json', 'utf8');
      },
    });
    expect((await api(degradedServer, 'POST', '/api/import/preview', doc)).status).toBe(503);
    expect((await api(degradedServer, 'POST', '/api/import', doc)).status).toBe(503);
    expect((await api(degradedServer, 'GET', '/api/export?tag=work')).status).toBe(503);
  });

  it('rejects strictly older updatedAt as conflict, nested prototype-pollution keys, and raw >5 MiB bodies', async () => {
    const server = await startServer();
    await api(server, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Local', body: 'Local body' }));
    const local1 = (await api(server, 'GET', `/api/snippets/${ID1}`)).json.snippet;
    const beforeDisk = await fs.readFile(server.dataFile, 'utf8');

    // Strictly older updatedAt -> conflict, local untouched
    const olderDoc = importDoc({
      snippets: [
        exportSnippet({
          id: ID1,
          title: 'Older incoming',
          body: 'Older body',
          updatedAt: '2000-01-01T00:00:00.000Z',
          revision: 1,
        }),
      ],
    });
    const mergeOlder = await api(server, 'POST', '/api/import?mode=merge', olderDoc);
    expect(mergeOlder.status).toBe(200);
    expect(mergeOlder.json).toMatchObject({ ok: true, creates: 0, updates: 0, skipped: 0 });
    expect(mergeOlder.json.conflicts).toHaveLength(1);
    expect(mergeOlder.json.conflicts[0].id).toBe(ID1);
    expect((await api(server, 'GET', `/api/snippets/${ID1}`)).json.snippet).toEqual(local1);

    // Nested prototype-pollution key inside snippets[0]
    const nestedProto =
      '{"version":1,"nextRevision":2,"snippets":[{"id":"' +
      ID2 +
      '","title":"T","body":"B","tags":[],"pinned":false,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","revision":1,"__proto__":{"polluted":true}}],"scratchpad":""}';
    expect((await api(server, 'POST', '/api/import/preview', nestedProto)).status).toBe(400);
    expect((await api(server, 'POST', '/api/import', nestedProto)).status).toBe(400);

    // Raw HTTP body > MAX_IMPORT_BYTES returns 413 on both preview and import
    const oversizedBody = JSON.stringify(
      importDoc({
        snippets: [],
        scratchpad: 'x'.repeat(MAX_IMPORT_BYTES + 1024),
      }),
    );
    expect((await api(server, 'POST', '/api/import/preview', oversizedBody)).status).toBe(413);
    expect((await api(server, 'POST', '/api/import', oversizedBody)).status).toBe(413);
    expect(await fs.readFile(server.dataFile, 'utf8')).toBe(beforeDisk);
  });
});
