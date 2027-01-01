import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AppError,
  MAX_IMPORT_BYTES,
  ValidationError,
  assertSafeJsonStructure,
  type ImportMode,
  type ScratchpadPolicy,
  type Snippet,
} from './validation';
import type { Store } from './store';

const OTHER_BODY_LIMIT = MAX_IMPORT_BYTES + 64 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export interface AppOptions {
  store: Store;
  distDir: string;
}

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function setSecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof AppError) {
    const body: { error: string; fields?: Record<string, string> } = { error: error.message };
    if (error.fields) body.fields = error.fields;
    sendJson(res, error.status, body);
    return;
  }
  sendJson(res, 500, { error: 'Internal server error.' });
}

function checkHostAndOrigin(req: IncomingMessage): void {
  const port = req.socket.localPort;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    throw new AppError(403, 'Forbidden host.');
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const value = (Array.isArray(origin) ? origin[0] : origin).toLowerCase();
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    if (!allowedOrigins.has(value)) {
      throw new AppError(403, 'Forbidden origin.');
    }
  }
}

function checkJsonContentType(req: IncomingMessage): void {
  const method = req.method ?? 'GET';
  if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT') return;
  const header = req.headers['content-type'];
  const value = Array.isArray(header) ? header[0] : header;
  const mediaType = value?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new AppError(415, 'Content-Type must be application/json.');
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new AppError(413, 'Payload exceeds the 5 MiB limit.'));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => reject(error));
  });
}

function parseJsonBody(body: Buffer): unknown {
  if (body.length === 0) {
    throw new ValidationError('Request body must be JSON.');
  }
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ValidationError('Request body is not valid JSON.');
  }
}

function decodeSnippetId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AppError(404, 'Snippet not found.');
  }
}

async function handleStatic(req: IncomingMessage, res: ServerResponse, rawPath: string, distDir: string): Promise<void> {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    throw new AppError(404, 'Not found.');
  }
  if (/%2f|%5c/i.test(rawPath)) throw new AppError(404, 'Not found.');
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new AppError(404, 'Not found.');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    throw new AppError(404, 'Not found.');
  }
  const segments = decoded.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new AppError(404, 'Not found.');
  }

  const root = path.resolve(distDir);
  const relativePath = decoded === '/' || decoded === '' ? '/index.html' : decoded;
  const filePath = path.resolve(root, `.${relativePath}`);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    throw new AppError(404, 'Not found.');
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw new AppError(404, 'Not found.');
  }
  if (!stat.isFile()) throw new AppError(404, 'Not found.');

  let data: Buffer;
  try {
    data = await fs.readFile(filePath);
  } catch {
    throw new AppError(404, 'Not found.');
  }
  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.statusCode = 200;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', data.length);
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(data);
  }
}

function parseSingleQueryParam(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  if (values.length > 1) {
    throw new ValidationError(`Repeated query parameter: ${name}.`);
  }
  return values.length === 1 ? values[0] : undefined;
}

function parseImportMode(value: unknown): ImportMode {
  if (value === 'replace' || value === 'merge') return value;
  throw new ValidationError('Import mode must be "replace" or "merge".', {
    mode: 'Invalid import mode.',
  });
}

function parseScratchpadPolicy(value: unknown): ScratchpadPolicy {
  if (value === 'keep' || value === 'append' || value === 'replace') return value;
  throw new ValidationError('Scratchpad policy must be "keep", "append", or "replace".', {
    scratchpadPolicy: 'Invalid scratchpad policy.',
  });
}

function parseImportEnvelope(
  body: unknown,
  queryString: string,
): { document: unknown; mode: ImportMode; scratchpadPolicy: ScratchpadPolicy } {
  const params = new URLSearchParams(queryString);
  const queryModeRaw = parseSingleQueryParam(params, 'mode');
  const queryPolicyRaw = parseSingleQueryParam(params, 'scratchpadPolicy');

  const isWrapper =
    typeof body === 'object' && body !== null && !Array.isArray(body) && 'document' in body;

  let bodyModeRaw: unknown;
  let bodyPolicyRaw: unknown;
  let document: unknown = body;

  if (isWrapper) {
    const record = body as Record<string, unknown>;
    const allowed = new Set(['mode', 'scratchpadPolicy', 'document']);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw new ValidationError(`Unknown import field: ${key}.`);
      }
    }
    bodyModeRaw = record.mode;
    bodyPolicyRaw = record.scratchpadPolicy;
    document = record.document;
  }

  if (queryModeRaw !== undefined && bodyModeRaw !== undefined && queryModeRaw !== bodyModeRaw) {
    throw new ValidationError('Conflicting mode between query parameter and request body.');
  }
  if (
    queryPolicyRaw !== undefined &&
    bodyPolicyRaw !== undefined &&
    queryPolicyRaw !== bodyPolicyRaw
  ) {
    throw new ValidationError('Conflicting scratchpadPolicy between query parameter and request body.');
  }

  const rawMode = queryModeRaw ?? bodyModeRaw;
  const rawPolicy = queryPolicyRaw ?? bodyPolicyRaw;
  const mode = rawMode !== undefined ? parseImportMode(rawMode) : 'replace';
  const scratchpadPolicy = rawPolicy !== undefined ? parseScratchpadPolicy(rawPolicy) : 'keep';

  return { document, mode, scratchpadPolicy };
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, options: AppOptions): Promise<void> {
  checkHostAndOrigin(req);
  checkJsonContentType(req);

  const url = req.url ?? '/';
  const queryIndex = url.indexOf('?');
  const rawPath = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const queryString = queryIndex === -1 ? '' : url.slice(queryIndex + 1);
  const method = req.method ?? 'GET';

  if (rawPath !== '/api' && !rawPath.startsWith('/api/')) {
    await handleStatic(req, res, rawPath || '/', options.distDir);
    return;
  }

  const segments = rawPath.split('/').filter((segment) => segment.length > 0);
  const { store } = options;
  const bodyLimit =
    rawPath === '/api/import' || rawPath === '/api/import/preview'
      ? MAX_IMPORT_BYTES
      : OTHER_BODY_LIMIT;

  if (segments.length === 2 && segments[1] === 'status') {
    if (method !== 'GET') throw new AppError(404, 'Not found.');
    sendJson(res, 200, store.status());
    return;
  }

  if (segments.length === 2 && segments[1] === 'snippets') {
    if (method === 'GET') {
      sendJson(res, 200, { snippets: store.listSnippets() });
      return;
    }
    if (method === 'POST') {
      const body = parseJsonBody(await readBody(req, bodyLimit));
      const result = await store.createSnippet(body);
      sendJson(res, result.status, { snippet: result.snippet });
      return;
    }
    throw new AppError(404, 'Not found.');
  }

  if (segments.length === 3 && segments[1] === 'snippets') {
    const id = decodeSnippetId(segments[2]);
    if (method === 'GET') {
      const snippet: Snippet = store.getSnippet(id);
      sendJson(res, 200, { snippet });
      return;
    }
    if (method === 'PATCH') {
      const body = parseJsonBody(await readBody(req, bodyLimit));
      const snippet = await store.patchSnippet(id, body);
      sendJson(res, 200, { snippet });
      return;
    }
    if (method === 'DELETE') {
      await store.deleteSnippet(id);
      sendJson(res, 200, { ok: true });
      return;
    }
    throw new AppError(404, 'Not found.');
  }

  if (segments.length === 2 && segments[1] === 'scratchpad') {
    if (method === 'GET') {
      sendJson(res, 200, { content: store.getScratchpad() });
      return;
    }
    if (method === 'PUT') {
      const body = parseJsonBody(await readBody(req, bodyLimit));
      const content = await store.setScratchpad(body);
      sendJson(res, 200, { ok: true, content });
      return;
    }
    throw new AppError(404, 'Not found.');
  }

  if (segments.length === 2 && segments[1] === 'export') {
    if (method !== 'GET') throw new AppError(404, 'Not found.');
    const params = new URLSearchParams(queryString);
    const tag = parseSingleQueryParam(params, 'tag');
    if (tag !== undefined && tag.trim().length === 0) {
      throw new ValidationError('Tag filter must not be blank.', { tag: 'Tag filter must not be blank.' });
    }
    sendJson(res, 200, store.exportDocument(tag !== undefined ? { tag: tag.trim() } : {}));
    return;
  }

  if (segments.length === 3 && segments[1] === 'import' && segments[2] === 'preview') {
    if (method !== 'POST') throw new AppError(404, 'Not found.');
    const body = parseJsonBody(await readBody(req, MAX_IMPORT_BYTES));
    assertSafeJsonStructure(body);
    const { document, mode, scratchpadPolicy } = parseImportEnvelope(body, queryString);
    const preview = await store.previewImport(document, { mode, scratchpadPolicy });
    sendJson(res, 200, preview);
    return;
  }

  if (segments.length === 2 && segments[1] === 'import') {
    if (method !== 'POST') throw new AppError(404, 'Not found.');
    const body = parseJsonBody(await readBody(req, MAX_IMPORT_BYTES));
    assertSafeJsonStructure(body);
    const { document, mode, scratchpadPolicy } = parseImportEnvelope(body, queryString);
    const result = await store.importDocument(document, { mode, scratchpadPolicy });
    sendJson(res, 200, result);
    return;
  }

  throw new AppError(404, 'Not found.');
}

export function createApp(options: AppOptions): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void handleRequest(req, res, options).catch((error: unknown) => {
      sendError(res, error);
    });
  };
}
