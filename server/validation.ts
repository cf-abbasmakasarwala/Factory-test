export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_STATE_BYTES = 5 * 1024 * 1024;
export const MAX_JSON_DEPTH = 16;
export const MAX_TITLE_LENGTH = 200;
export const MAX_BODY_LENGTH = 100000;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 50;
export const MAX_REVISION = Number.MAX_SAFE_INTEGER - 1;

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

export interface MergePlanResult {
  nextState: AppState;
  creates: number;
  updates: number;
  skipped: number;
  conflicts: ImportConflict[];
}

const FIXED_EXPORTED_AT = '1970-01-01T00:00:00.000Z';
const ISO_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isValidIsoDateTime(value: string): boolean {
  const match = ISO_DATE_TIME_RE.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day, hour, minute, second, zone] = match;
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(Number(hour), Number(minute), Number(second), 0);
  return (
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day) &&
    date.getUTCHours() === Number(hour) &&
    date.getUTCMinutes() === Number(minute) &&
    date.getUTCSeconds() === Number(second)
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

export interface AppState {
  version: 1;
  nextRevision: number;
  snippets: Snippet[];
  scratchpad: string;
}

export interface ExportDocument {
  version: 1;
  exportedAt: string;
  nextRevision: number;
  snippets: Snippet[];
  scratchpad: string;
}

export class AppError extends Error {
  status: number;
  fields?: Record<string, string>;

  constructor(status: number, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.fields = fields;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, fields?: Record<string, string>) {
    super(400, message, fields);
    this.name = 'ValidationError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ValidationError('Title is required.', { title: 'Title is required.' });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Title is required.', { title: 'Title is required.' });
  }
  if (codePointLength(trimmed) > MAX_TITLE_LENGTH) {
    const message = `Title must be at most ${MAX_TITLE_LENGTH} characters.`;
    throw new ValidationError(message, { title: message });
  }
  return trimmed;
}

export function normalizeBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    const message = 'Body is required.';
    throw new ValidationError(message, { body: message });
  }
  if (codePointLength(value) > MAX_BODY_LENGTH) {
    const message = `Body must be at most ${MAX_BODY_LENGTH} characters.`;
    throw new ValidationError(message, { body: message });
  }
  return value;
}

export function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError('Tags must be a list of strings.', { tags: 'Tags must be a list of strings.' });
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      const message = 'Each tag must be text.';
      throw new ValidationError(message, { tags: message });
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (codePointLength(trimmed) > MAX_TAG_LENGTH) {
      const message = `Each tag must be at most ${MAX_TAG_LENGTH} characters.`;
      throw new ValidationError(message, { tags: message });
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(trimmed);
  }
  if (tags.length > MAX_TAGS) {
    const message = `Use at most ${MAX_TAGS} tags.`;
    throw new ValidationError(message, { tags: message });
  }
  return tags;
}

function normalizeTimestamp(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    const message = `${fieldName} must be a valid date.`;
    throw new ValidationError(message, { [fieldName]: message });
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    const message = `${fieldName} must be a valid date.`;
    throw new ValidationError(message, { [fieldName]: message });
  }
  return new Date(parsed).toISOString();
}

export function normalizeRevision(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_REVISION) {
    const message = `${fieldName} must be a positive safe integer.`;
    throw new ValidationError(message, { [fieldName]: message });
  }
  return value;
}

export function validateCreateInput(raw: unknown): { id: string; title: string; body: string; tags: string[] } {
  if (!isRecord(raw)) throw new ValidationError('Snippet payload must be an object.');
  const allowed = new Set(['id', 'title', 'body', 'tags']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown field: ${key}.`);
  }
  if (!isValidId(raw.id)) {
    throw new ValidationError('A valid lowercase UUID is required for id.', { id: 'A valid lowercase UUID is required.' });
  }
  return {
    id: raw.id,
    title: normalizeTitle(raw.title),
    body: normalizeBody(raw.body),
    tags: normalizeTags(raw.tags),
  };
}

export interface PatchInput {
  title?: string;
  body?: string;
  tags?: string[];
  pinned?: boolean;
}

export function validatePatchInput(raw: unknown): PatchInput {
  if (!isRecord(raw)) throw new ValidationError('Snippet patch must be an object.');
  const allowed = new Set(['title', 'body', 'tags', 'pinned']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown field: ${key}.`);
  }
  const patch: PatchInput = {};
  if ('title' in raw) patch.title = normalizeTitle(raw.title);
  if ('body' in raw) patch.body = normalizeBody(raw.body);
  if ('tags' in raw) patch.tags = normalizeTags(raw.tags);
  if ('pinned' in raw) {
    if (typeof raw.pinned !== 'boolean') {
      throw new ValidationError('Pinned must be true or false.', { pinned: 'Pinned must be true or false.' });
    }
    patch.pinned = raw.pinned;
  }
  return patch;
}

export function validateScratchpadInput(raw: unknown): string {
  if (!isRecord(raw)) throw new ValidationError('Scratchpad payload must be an object.');
  const allowed = new Set(['content']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown field: ${key}.`);
  }
  if (typeof raw.content !== 'string') {
    throw new ValidationError('Scratchpad content must be text.', { content: 'Scratchpad content must be text.' });
  }
  return raw.content;
}

function validateSnippetObject(raw: unknown): Snippet {
  if (!isRecord(raw)) throw new ValidationError('Each snippet must be an object.');
  const required = ['id', 'title', 'body', 'tags', 'pinned', 'createdAt', 'updatedAt', 'revision'];
  const allowed = new Set(required);
  for (const key of required) {
    if (!(key in raw)) throw new ValidationError(`Snippet is missing field: ${key}.`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown snippet field: ${key}.`);
  }
  if (!isValidId(raw.id)) {
    throw new ValidationError('Snippet id must be a lowercase UUID.', { id: 'Invalid snippet id.' });
  }
  if (typeof raw.pinned !== 'boolean') {
    throw new ValidationError('Snippet pinned must be true or false.', { pinned: 'Invalid pinned value.' });
  }
  return {
    id: raw.id,
    title: normalizeTitle(raw.title),
    body: normalizeBody(raw.body),
    tags: normalizeTags(raw.tags),
    pinned: raw.pinned,
    createdAt: normalizeTimestamp(raw.createdAt, 'createdAt'),
    updatedAt: normalizeTimestamp(raw.updatedAt, 'updatedAt'),
    revision: normalizeRevision(raw.revision, 'revision'),
  };
}

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Rejects prototype-pollution keys and JSON structures deeper than maxDepth. */
export function assertSafeJsonStructure(value: unknown, maxDepth = MAX_JSON_DEPTH): void {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) {
      throw new ValidationError('JSON payload exceeds maximum nesting depth.');
    }
    const { node, depth } = current;
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        stack.push({ node: node[index], depth: depth + 1 });
      }
      continue;
    }
    if (isRecord(node)) {
      for (const key of Object.getOwnPropertyNames(node)) {
        if (FORBIDDEN_JSON_KEYS.has(key)) {
          throw new ValidationError(`Unsafe property name in JSON payload: ${key}.`);
        }
        stack.push({ node: node[key], depth: depth + 1 });
      }
    }
  }
}

function validateStateParts(raw: Record<string, unknown>, options: { allowDuplicateIds?: boolean } = {}): AppState {
  if (raw.version !== 1) {
    throw new ValidationError('Only data version 1 is supported.', { version: 'Unsupported version.' });
  }
  if (!Array.isArray(raw.snippets)) {
    throw new ValidationError('Snippets must be an array.', { snippets: 'Snippets must be an array.' });
  }
  if (typeof raw.scratchpad !== 'string') {
    throw new ValidationError('Scratchpad must be text.', { scratchpad: 'Scratchpad must be text.' });
  }
  const nextRevision = normalizeRevision(raw.nextRevision, 'nextRevision');

  const snippets: Snippet[] = [];
  const ids = new Set<string>();
  const revisions = new Set<number>();
  for (const entry of raw.snippets) {
    const snippet = validateSnippetObject(entry);
    if (!options.allowDuplicateIds) {
      if (ids.has(snippet.id)) {
        throw new ValidationError('Snippet ids must be unique.', { snippets: 'Duplicate snippet id.' });
      }
      if (revisions.has(snippet.revision)) {
        throw new ValidationError('Snippet revisions must be unique.', { snippets: 'Duplicate snippet revision.' });
      }
      ids.add(snippet.id);
      revisions.add(snippet.revision);
    }
    snippets.push(snippet);
  }

  const maxRevision = snippets.reduce((max, snippet) => Math.max(max, snippet.revision), 0);
  if (nextRevision < maxRevision + 1) {
    throw new ValidationError('nextRevision must be greater than every snippet revision.', {
      nextRevision: 'nextRevision is too small.',
    });
  }

  return { version: 1, nextRevision, snippets, scratchpad: raw.scratchpad };
}

export function validateStoredState(raw: unknown): AppState {
  if (!isRecord(raw)) throw new ValidationError('Stored data must be an object.');
  const allowed = new Set(['version', 'nextRevision', 'snippets', 'scratchpad']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown stored field: ${key}.`);
  }
  for (const key of allowed) {
    if (!(key in raw)) throw new ValidationError(`Stored data is missing field: ${key}.`);
  }
  return validateStateParts(raw);
}

export function validateImportDocument(raw: unknown, options: { allowDuplicateIds?: boolean } = {}): AppState {
  if (!isRecord(raw)) throw new ValidationError('Import file must contain a JSON object.');
  const allowed = new Set(['version', 'exportedAt', 'nextRevision', 'snippets', 'scratchpad']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ValidationError(`Unknown import field: ${key}.`);
  }
  if ('exportedAt' in raw) {
    if (typeof raw.exportedAt !== 'string' || !isValidIsoDateTime(raw.exportedAt)) {
      throw new ValidationError('exportedAt must be a valid ISO date string.', {
        exportedAt: 'Invalid exportedAt.',
      });
    }
  }
  for (const key of ['version', 'nextRevision', 'snippets', 'scratchpad']) {
    if (!(key in raw)) throw new ValidationError(`Import is missing field: ${key}.`);
  }
  return validateStateParts(raw, options);
}

function snippetsContentEqual(a: Snippet, b: Snippet): boolean {
  return (
    a.title === b.title &&
    a.body === b.body &&
    a.pinned === b.pinned &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, index) => tag === b.tags[index])
  );
}

function resolveScratchpad(existing: string, incoming: string, policy: ScratchpadPolicy): string {
  if (policy === 'keep') return existing;
  if (policy === 'replace') return incoming;
  if (existing.length > 0 && incoming.length > 0) return `${existing}\n\n${incoming}`;
  if (incoming.length > 0) return incoming;
  return existing;
}

/** Computes a deterministic merge or replace plan without mutating currentState. */
export function computeMergePlan(
  currentState: AppState,
  incomingDoc: AppState,
  mode: ImportMode,
  scratchpadPolicy: ScratchpadPolicy,
  nowIso: string,
): MergePlanResult {
  if (mode === 'replace') {
    const existingById = new Map(currentState.snippets.map((snippet) => [snippet.id, snippet]));
    let creates = 0;
    let updates = 0;
    let skipped = 0;
    for (const incoming of incomingDoc.snippets) {
      const local = existingById.get(incoming.id);
      if (!local) {
        creates += 1;
      } else if (snippetsContentEqual(local, incoming)) {
        skipped += 1;
      } else {
        updates += 1;
      }
    }
    return {
      nextState: {
        version: 1,
        nextRevision: incomingDoc.nextRevision,
        snippets: incomingDoc.snippets.map((snippet) => ({ ...snippet, tags: [...snippet.tags] })),
        scratchpad: incomingDoc.scratchpad,
      },
      creates,
      updates,
      skipped,
      conflicts: [],
    };
  }

  let nextRevision = currentState.nextRevision;
  const mergedSnippets = currentState.snippets.map((snippet) => ({ ...snippet, tags: [...snippet.tags] }));
  const indexById = new Map<string, number>();
  mergedSnippets.forEach((snippet, index) => indexById.set(snippet.id, index));

  const seenIncoming = new Set<string>();
  let creates = 0;
  let updates = 0;
  let skipped = 0;
  const conflicts: ImportConflict[] = [];

  for (const incoming of incomingDoc.snippets) {
    if (seenIncoming.has(incoming.id)) {
      conflicts.push({ id: incoming.id, reason: 'Duplicate snippet ID in import file.' });
      continue;
    }
    seenIncoming.add(incoming.id);

    const existingIndex = indexById.get(incoming.id);
    if (existingIndex === undefined) {
      if (nextRevision >= MAX_REVISION) {
        throw new AppError(400, 'Revision limit reached. Export your data and start a new data file.');
      }
      mergedSnippets.push({
        ...incoming,
        tags: [...incoming.tags],
        revision: nextRevision,
      });
      indexById.set(incoming.id, mergedSnippets.length - 1);
      nextRevision += 1;
      creates += 1;
      continue;
    }

    const local = mergedSnippets[existingIndex];
    if (snippetsContentEqual(local, incoming)) {
      skipped += 1;
      continue;
    }

    if (Date.parse(incoming.updatedAt) > Date.parse(local.updatedAt)) {
      if (nextRevision >= MAX_REVISION) {
        throw new AppError(400, 'Revision limit reached. Export your data and start a new data file.');
      }
      mergedSnippets[existingIndex] = {
        ...incoming,
        tags: [...incoming.tags],
        createdAt: local.createdAt,
        updatedAt: nowIso,
        revision: nextRevision,
      };
      nextRevision += 1;
      updates += 1;
    } else {
      conflicts.push({ id: incoming.id, reason: 'Local snippet has newer or equal updatedAt.' });
    }
  }

  const scratchpad = resolveScratchpad(currentState.scratchpad, incomingDoc.scratchpad, scratchpadPolicy);
  return {
    nextState: {
      version: 1,
      nextRevision,
      snippets: mergedSnippets,
      scratchpad,
    },
    creates,
    updates,
    skipped,
    conflicts,
  };
}

export function createExportDocument(state: AppState, exportedAt: string, tag?: string): ExportDocument {
  const normalizedTag = tag !== undefined ? tag.trim().toLowerCase() : undefined;
  const snippets =
    normalizedTag !== undefined
      ? state.snippets
          .filter((snippet) => snippet.tags.some((entry) => entry.toLowerCase() === normalizedTag))
          .map((snippet) => ({ ...snippet, tags: [...snippet.tags] }))
      : state.snippets.map((snippet) => ({ ...snippet, tags: [...snippet.tags] }));

  return {
    version: 1,
    exportedAt,
    nextRevision: state.nextRevision,
    snippets,
    scratchpad: state.scratchpad,
  };
}

export function exportEnvelopeOverheadBytes(): number {
  return Buffer.byteLength(`"exportedAt":"${FIXED_EXPORTED_AT}",`, 'utf8');
}

export function emptyState(): AppState {
  return { version: 1, nextRevision: 1, snippets: [], scratchpad: '' };
}
