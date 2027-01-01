// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_IMPORT_BYTES } from '../server/validation';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const MISSING = '99999999-9999-4999-8999-999999999999';

interface SpawnedServer {
  baseUrl: string;
  port: number;
  stop: () => Promise<void>;
  output: () => string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function startProcessServer(dataFile: string): Promise<SpawnedServer> {
  const child = spawn(process.execPath, [TSX_CLI, 'server/index.ts'], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: '0', DATA_FILE: dataFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const stop = async (): Promise<void> => {
    await stopProcess(child);
  };
  const registered = async (): Promise<void> => {
    await stop();
  };
  cleanups.push(registered);

  return new Promise<SpawnedServer>((resolve, reject) => {
    const timer = setTimeout(() => {
      void stop();
      reject(new Error(`Server did not start in time.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 15000);

    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/Listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      const port = Number(match[1]);
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        stop,
        output: () => `stdout: ${stdout}\nstderr: ${stderr}`,
      });
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Server exited before listening (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
}

interface ApiResponse {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

async function api(
  baseUrl: string,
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
  const response = await fetch(`${baseUrl}${route}`, init);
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

function snippetInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID1,
    title: 'First snippet',
    body: '# Heading\n\nSome **text**',
    tags: ['work'],
    ...overrides,
  };
}

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-test-integration-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function tempFiles(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
}

describe('integration.process-lifecycle', () => {
  it(
    'runs the real server process and persists snippets, ordering and scratchpad across restarts',
    async () => {
      const dir = await tempDir();
      const dataFile = path.join(dir, 'nested', 'deeper', 'app-data.json');
      const scratchpad = 'line one\nline two\n\n- item\n\t"quoted" ✓\n';

      const first = await startProcessServer(dataFile);
      try {
        expect((await api(first.baseUrl, 'GET', '/api/status')).json).toEqual({ ok: true });
        expect((await api(first.baseUrl, 'GET', '/api/snippets')).json).toEqual({ snippets: [] });
        expect((await api(first.baseUrl, 'GET', '/api/scratchpad')).json).toEqual({ content: '' });

        const created1 = await api(
          first.baseUrl,
          'POST',
          '/api/snippets',
          snippetInput({ title: '  Process snippet  ', tags: ['x', 'X', ' y '] }),
        );
        expect(created1.status).toBe(201);
        expect(created1.json.snippet).toMatchObject({
          id: ID1,
          title: 'Process snippet',
          tags: ['x', 'y'],
          pinned: false,
          revision: 1,
        });

        const created2 = await api(
          first.baseUrl,
          'POST',
          '/api/snippets',
          snippetInput({ id: ID2, title: 'Second snippet', body: 'second body' }),
        );
        expect(created2.status).toBe(201);
        expect(created2.json.snippet.revision).toBe(2);

        const pinned = await api(first.baseUrl, 'PATCH', `/api/snippets/${ID1}`, { pinned: true });
        expect(pinned.status).toBe(200);
        expect(pinned.json.snippet).toMatchObject({ pinned: true, revision: 1 });

        expect((await api(first.baseUrl, 'PUT', '/api/scratchpad', { content: scratchpad })).status).toBe(200);

        const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
        expect(onDisk).toMatchObject({ version: 1, nextRevision: 3, scratchpad });
        expect(onDisk.snippets).toHaveLength(2);
        expect(await tempFiles(path.dirname(dataFile))).toEqual([]);
      } finally {
        await first.stop();
      }

      const second = await startProcessServer(dataFile);
      try {
        expect((await api(second.baseUrl, 'GET', '/api/status')).json).toEqual({ ok: true });
        const restored = await api(second.baseUrl, 'GET', '/api/snippets');
        expect(restored.json.snippets.map((snippet: any) => snippet.id)).toEqual([ID1, ID2]);
        expect(restored.json.snippets[0]).toMatchObject({ id: ID1, title: 'Process snippet', pinned: true });
        expect((await api(second.baseUrl, 'GET', '/api/scratchpad')).json.content).toBe(scratchpad);

        const repeat = await api(
          second.baseUrl,
          'POST',
          '/api/snippets',
          snippetInput({ title: 'Process snippet', tags: ['x', 'y'] }),
        );
        expect(repeat.status).toBe(200);
        expect(repeat.json.snippet).toEqual(restored.json.snippets[0]);

        const conflict = await api(
          second.baseUrl,
          'POST',
          '/api/snippets',
          snippetInput({ title: 'Different content', tags: ['x', 'y'] }),
        );
        expect(conflict.status).toBe(409);

        const edit = await api(second.baseUrl, 'PATCH', `/api/snippets/${ID2}`, {
          title: 'Second edited',
          body: 'edited body',
        });
        expect(edit.status).toBe(200);
        expect(edit.json.snippet.revision).toBe(3);

        expect((await api(second.baseUrl, 'DELETE', `/api/snippets/${ID1}`)).status).toBe(200);
        expect((await api(second.baseUrl, 'PUT', '/api/scratchpad', { content: '' })).status).toBe(200);
        expect((await api(second.baseUrl, 'GET', '/api/snippets')).json.snippets.map((snippet: any) => snippet.id)).toEqual([
          ID2,
        ]);
        expect(await tempFiles(path.dirname(dataFile))).toEqual([]);
      } finally {
        await second.stop();
      }

      const third = await startProcessServer(dataFile);
      try {
        expect((await api(third.baseUrl, 'GET', '/api/status')).json).toEqual({ ok: true });
        const snippets = (await api(third.baseUrl, 'GET', '/api/snippets')).json.snippets;
        expect(snippets).toHaveLength(1);
        expect(snippets[0]).toMatchObject({ id: ID2, title: 'Second edited', body: 'edited body', revision: 3 });
        expect((await api(third.baseUrl, 'GET', '/api/scratchpad')).json).toEqual({ content: '' });
        expect((await api(third.baseUrl, 'GET', `/api/snippets/${ID1}`)).status).toBe(404);
      } finally {
        await third.stop();
      }
    },
    30000,
  );

  it(
    'starts a real process in degraded read-only mode for a corrupt data file without touching it',
    async () => {
      const dir = await tempDir();
      const dataFile = path.join(dir, 'data', 'app-data.json');
      await fs.mkdir(path.dirname(dataFile), { recursive: true });
      await fs.writeFile(dataFile, '{not valid json', 'utf8');
      await fs.writeFile(path.join(path.dirname(dataFile), 'other.txt'), 'keep me', 'utf8');
      const beforeBytes = await fs.readFile(dataFile);
      const beforeStat = await fs.stat(dataFile);

      const server = await startProcessServer(dataFile);
      try {
        const status = await api(server.baseUrl, 'GET', '/api/status');
        expect(status.status).toBe(200);
        expect(status.json.ok).toBe(false);
        expect(typeof status.json.storageError).toBe('string');
        expect((await api(server.baseUrl, 'GET', '/api/snippets')).json).toEqual({ snippets: [] });
        expect((await api(server.baseUrl, 'GET', '/api/scratchpad')).json).toEqual({ content: '' });

        expect((await api(server.baseUrl, 'POST', '/api/snippets', snippetInput())).status).toBe(503);
        expect((await api(server.baseUrl, 'PUT', '/api/scratchpad', { content: 'x' })).status).toBe(503);
        expect((await api(server.baseUrl, 'POST', '/api/import', { version: 1 })).status).toBe(503);
        expect((await api(server.baseUrl, 'GET', '/api/export')).status).toBe(503);

        expect(await fs.readFile(dataFile)).toEqual(beforeBytes);
        expect((await fs.stat(dataFile)).mtimeMs).toBe(beforeStat.mtimeMs);
        expect(await fs.readFile(path.join(path.dirname(dataFile), 'other.txt'), 'utf8')).toBe('keep me');
        expect(await tempFiles(path.dirname(dataFile))).toEqual([]);
        expect((await api(server.baseUrl, 'GET', '/api/status')).json.ok).toBe(false);
      } finally {
        await server.stop();
      }
    },
    20000,
  );
});

describe('integration.boundaries', () => {
  it(
    'serialises duplicate creates, resolves delete/recreate lifecycles and leaves no temp files',
    async () => {
      const dir = await tempDir();
      const dataFile = path.join(dir, 'data', 'app-data.json');
      const server = await startProcessServer(dataFile);
      try {
        const identical = await Promise.all([
          api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ title: 'Same' })),
          api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ title: 'Same' })),
        ]);
        expect(identical.map((response) => response.status).sort()).toEqual([200, 201]);
        expect(identical[0].json.snippet).toEqual(identical[1].json.snippet);
        expect(identical[0].json.snippet).toMatchObject({ id: ID1, revision: 1 });

        const listAfterIdentical = (await api(server.baseUrl, 'GET', '/api/snippets')).json.snippets;
        expect(listAfterIdentical).toHaveLength(1);

        const conflicting = await Promise.all([
          api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'One' })),
          api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ id: ID2, title: 'Two' })),
        ]);
        expect(conflicting.map((response) => response.status).sort()).toEqual([201, 409]);
        const winner = conflicting.find((response) => response.status === 201)!;
        const storedWinner = (await api(server.baseUrl, 'GET', `/api/snippets/${ID2}`)).json.snippet;
        expect(storedWinner).toEqual(winner.json.snippet);
        expect(storedWinner.revision).toBe(2);

        expect((await api(server.baseUrl, 'DELETE', `/api/snippets/${ID1}`)).status).toBe(200);
        const afterDelete = await fs.readFile(dataFile, 'utf8');
        const missingDelete = await api(server.baseUrl, 'DELETE', `/api/snippets/${ID1}`);
        expect(missingDelete.status).toBe(404);
        expect(typeof missingDelete.json.error).toBe('string');
        expect((await api(server.baseUrl, 'PATCH', `/api/snippets/${ID1}`, { title: 'Nope' })).status).toBe(404);
        expect((await api(server.baseUrl, 'GET', `/api/snippets/${ID1}`)).status).toBe(404);
        expect(await fs.readFile(dataFile, 'utf8')).toBe(afterDelete);

        const recreated = await api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ title: 'Recreated' }));
        expect(recreated.status).toBe(201);
        expect(recreated.json.snippet.revision).toBe(3);
        const ordered = (await api(server.baseUrl, 'GET', '/api/snippets')).json.snippets;
        expect(ordered.map((snippet: any) => snippet.id)).toEqual([ID1, ID2]);
        expect(await tempFiles(path.dirname(dataFile))).toEqual([]);
      } finally {
        await server.stop();
      }
    },
    20000,
  );

  it(
    'rejects malformed snippet ids and oversized non-import payloads at the HTTP boundary without crashing',
    async () => {
      const dir = await tempDir();
      const dataFile = path.join(dir, 'data', 'app-data.json');
      const server = await startProcessServer(dataFile);
      try {
        await api(server.baseUrl, 'POST', '/api/snippets', snippetInput());
        const before = await fs.readFile(dataFile, 'utf8');

        const badRoutes = [
          '/api/snippets/%E0%A4%A',
          '/api/snippets/not-a-uuid',
          '/api/snippets/..%2F..%2Fetc%2Fpasswd',
          '/api/snippets/%2e%2e',
          `/api/snippets/${MISSING}`,
        ];
        for (const route of badRoutes) {
          for (const method of ['GET', 'PATCH', 'DELETE']) {
            const response = await api(
              server.baseUrl,
              method,
              route,
              method === 'PATCH' ? { title: 'Nope' } : undefined,
            );
            expect(response.status).toBe(404);
            expect(typeof response.json.error).toBe('string');
          }
        }
        expect(await fs.readFile(dataFile, 'utf8')).toBe(before);
        expect((await api(server.baseUrl, 'GET', '/api/snippets')).json.snippets).toHaveLength(1);

        const hugePayload = JSON.stringify(
          snippetInput({ id: ID2, body: 'x'.repeat(MAX_IMPORT_BYTES + 66 * 1024) }),
        );
        const oversized = await api(server.baseUrl, 'POST', '/api/snippets', hugePayload);
        expect(oversized.status).toBe(413);
        expect(await fs.readFile(dataFile, 'utf8')).toBe(before);
        expect((await api(server.baseUrl, 'GET', '/api/status')).json).toEqual({ ok: true });
      } finally {
        await server.stop();
      }
    },
    20000,
  );

  it(
    'persists merge imports, rolls back 5 MiB overflows, and serves tag-filtered exports across restarts',
    async () => {
      const dir = await tempDir();
      const dataFile = path.join(dir, 'data', 'app-data.json');
      const server = await startProcessServer(dataFile);
      try {
        await api(server.baseUrl, 'POST', '/api/snippets', snippetInput({ id: ID1, title: 'Local', tags: ['Alpha'] }));
        await api(server.baseUrl, 'PUT', '/api/scratchpad', { content: 'Local pad' });

        const doc = {
          version: 1,
          nextRevision: 5,
          snippets: [
            {
              id: ID2,
              title: 'Merged',
              body: 'Merged body',
              tags: ['Beta'],
              pinned: false,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z',
              revision: 1,
            },
          ],
          scratchpad: 'Imported pad',
        };

        const preview = await api(server.baseUrl, 'POST', '/api/import/preview?mode=merge&scratchpadPolicy=append', doc);
        expect(preview.status).toBe(200);
        expect(preview.json).toMatchObject({ valid: true, creates: 1, updates: 0, skipped: 0, conflicts: [] });

        const merged = await api(server.baseUrl, 'POST', '/api/import?mode=merge&scratchpadPolicy=append', doc);
        expect(merged.status).toBe(200);

        const beforeOverflow = await fs.readFile(dataFile, 'utf8');
        const huge = {
          version: 1,
          nextRevision: 2,
          snippets: [],
          scratchpad: 'x'.repeat(MAX_IMPORT_BYTES),
        };
        expect((await api(server.baseUrl, 'POST', '/api/import?mode=merge&scratchpadPolicy=replace', huge)).status).toBe(413);
        expect(await fs.readFile(dataFile, 'utf8')).toBe(beforeOverflow);

        const exportedBeta = await api(server.baseUrl, 'GET', '/api/export?tag=beta');
        expect(exportedBeta.status).toBe(200);
        expect(exportedBeta.json.snippets.map((s: any) => s.id)).toEqual([ID2]);
        expect(exportedBeta.json.scratchpad).toBe('Local pad\n\nImported pad');
      } finally {
        await server.stop();
      }

      const restarted = await startProcessServer(dataFile);
      try {
        expect((await api(restarted.baseUrl, 'GET', '/api/snippets')).json.snippets).toHaveLength(2);
        expect((await api(restarted.baseUrl, 'GET', '/api/scratchpad')).json.content).toBe('Local pad\n\nImported pad');
      } finally {
        await restarted.stop();
      }
    },
    20000,
  );
});
