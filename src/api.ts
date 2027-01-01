export interface Snippet {
  id: string;
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface ExportDocument {
  version: 1;
  exportedAt: string;
  nextRevision: number;
  snippets: Snippet[];
  scratchpad: string;
}

export interface CreateSnippetInput {
  id: string;
  title: string;
  body: string;
  tags?: string[];
}

export interface PatchSnippetInput {
  title?: string;
  body?: string;
  tags?: string[];
  pinned?: boolean;
}

export interface ApiStatus {
  ok: boolean;
  storageError?: string;
}

export class ApiError extends Error {
  status: number;
  fields?: Record<string, string>;

  constructor(status: number, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.fields = fields;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD' && init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, { ...init, headers });
  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    let message = response.statusText || `Request failed with status ${response.status}.`;
    let fields: Record<string, string> | undefined;
    if (isRecord(data) && typeof data.error === 'string') {
      message = data.error;
      if (isRecord(data.fields)) {
        const parsed: Record<string, string> = {};
        for (const [key, value] of Object.entries(data.fields)) {
          if (typeof value === 'string') parsed[key] = value;
        }
        fields = parsed;
      }
    }
    throw new ApiError(response.status, message, fields);
  }
  return data as T;
}

export async function getStatus(): Promise<ApiStatus> {
  return request<ApiStatus>('/api/status');
}

export async function listSnippets(): Promise<Snippet[]> {
  const data = await request<{ snippets: Snippet[] }>('/api/snippets');
  return data.snippets;
}

export async function createSnippet(input: CreateSnippetInput): Promise<Snippet> {
  const data = await request<{ snippet: Snippet }>('/api/snippets', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.snippet;
}

export async function updateSnippet(id: string, patch: PatchSnippetInput): Promise<Snippet> {
  const data = await request<{ snippet: Snippet }>(`/api/snippets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return data.snippet;
}

export async function deleteSnippet(id: string): Promise<void> {
  await request<{ ok: true }>(`/api/snippets/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function getScratchpad(): Promise<string> {
  const data = await request<{ content: string }>('/api/scratchpad');
  return data.content;
}

export async function updateScratchpad(content: string, options: { keepalive?: boolean } = {}): Promise<void> {
  await request<{ ok: true; content: string }>('/api/scratchpad', {
    method: 'PUT',
    body: JSON.stringify({ content }),
    ...(options.keepalive ? { keepalive: true } : {}),
  });
}

export type ImportMode = 'replace' | 'merge';
export type ScratchpadPolicy = 'keep' | 'append' | 'replace';

export interface ImportConflict {
  id: string;
  reason: string;
}

export interface ImportPreviewResult {
  valid: true;
  creates: number;
  updates: number;
  skipped: number;
  conflicts: ImportConflict[];
  estimatedBytes: number;
}

export interface ImportResult {
  ok: true;
  creates?: number;
  updates?: number;
  skipped?: number;
  conflicts?: ImportConflict[];
}

export interface ImportOptions {
  mode?: ImportMode;
  scratchpadPolicy?: ScratchpadPolicy;
}

function buildImportQuery(options: ImportOptions): string {
  const params = new URLSearchParams();
  if (options.mode) params.set('mode', options.mode);
  if (options.scratchpadPolicy) params.set('scratchpadPolicy', options.scratchpadPolicy);
  const query = params.toString();
  return query.length > 0 ? `?${query}` : '';
}

export async function exportData(options: { tag?: string } = {}): Promise<ExportDocument> {
  const query = options.tag ? `?tag=${encodeURIComponent(options.tag)}` : '';
  return request<ExportDocument>(`/api/export${query}`);
}

export async function previewImport(
  document: unknown,
  options: ImportOptions = {},
): Promise<ImportPreviewResult> {
  return request<ImportPreviewResult>(`/api/import/preview${buildImportQuery(options)}`, {
    method: 'POST',
    body: JSON.stringify(document),
  });
}

export async function importData(
  document: unknown,
  options: ImportOptions = {},
): Promise<ImportResult> {
  return request<ImportResult>(`/api/import${buildImportQuery(options)}`, {
    method: 'POST',
    body: JSON.stringify(document),
  });
}
