import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  AppError,
  MAX_REVISION,
  MAX_STATE_BYTES,
  assertSafeJsonStructure,
  computeMergePlan,
  createExportDocument,
  emptyState,
  exportEnvelopeOverheadBytes,
  validateCreateInput,
  validateImportDocument,
  validatePatchInput,
  validateScratchpadInput,
  validateStoredState,
  type AppState,
  type ExportDocument,
  type ImportMode,
  type ImportPreviewResult,
  type ImportResult,
  type PatchInput,
  type ScratchpadPolicy,
  type Snippet,
} from './validation';

const STORAGE_ERROR_MESSAGE =
  'Saved data could not be read or is invalid. Fix or restore the data file, then restart the app.';

function copySnippet(snippet: Snippet): Snippet {
  return { ...snippet, tags: [...snippet.tags] };
}

function tagsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

function sortSnippets(snippets: Snippet[]): Snippet[] {
  return [...snippets].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.revision !== b.revision) return b.revision - a.revision;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export class Store {
  readonly dataFile: string;
  degradedReason: string | null = null;
  private state: AppState = emptyState();
  private queue: Promise<void> = Promise.resolve();

  private constructor(dataFile: string) {
    this.dataFile = dataFile;
  }

  static async open(dataFile: string): Promise<Store> {
    const store = new Store(dataFile);
    await store.load();
    return store;
  }

  private async load(): Promise<void> {
    try {
      const text = await fs.readFile(this.dataFile, 'utf8');
      const parsed: unknown = JSON.parse(text);
      this.state = validateStoredState(parsed);
      this.degradedReason = null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.state = emptyState();
        this.degradedReason = null;
        return;
      }
      this.state = emptyState();
      this.degradedReason = error instanceof Error ? error.message : String(error);
    }
  }

  status(): { ok: true } | { ok: false; storageError: string } {
    if (this.degradedReason !== null) {
      return { ok: false, storageError: STORAGE_ERROR_MESSAGE };
    }
    return { ok: true };
  }

  private assertWritable(): void {
    if (this.degradedReason !== null) {
      throw new AppError(503, STORAGE_ERROR_MESSAGE);
    }
  }

  private assertCanIncrementRevision(): void {
    if (this.state.nextRevision >= MAX_REVISION) {
      throw new AppError(400, 'Revision limit reached. Export your data and start a new data file.');
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async writeState(candidate: AppState): Promise<void> {
    const serialized = JSON.stringify(candidate);
    if (Buffer.byteLength(serialized, 'utf8') + exportEnvelopeOverheadBytes() > MAX_STATE_BYTES) {
      throw new AppError(413, 'Data exceeds the 5 MiB limit. Remove some content and try again.');
    }

    const directory = path.dirname(this.dataFile);
    const tempFile = `${this.dataFile}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(tempFile, serialized, 'utf8');
      await fs.rename(tempFile, this.dataFile);
    } catch {
      try {
        await fs.unlink(tempFile);
      } catch {
        // Temp file may not exist when mkdir or temp write failed.
      }
      throw new AppError(500, 'Saving failed. Check that the data file is writable and try again.');
    }
    this.state = candidate;
  }

  listSnippets(): Snippet[] {
    return sortSnippets(this.state.snippets).map(copySnippet);
  }

  getSnippet(id: string): Snippet {
    const snippet = this.state.snippets.find((entry) => entry.id === id);
    if (!snippet) throw new AppError(404, 'Snippet not found.');
    return copySnippet(snippet);
  }

  createSnippet(raw: unknown): Promise<{ status: number; snippet: Snippet }> {
    return this.enqueue(async () => {
      this.assertWritable();
      const input = validateCreateInput(raw);
      const existing = this.state.snippets.find((entry) => entry.id === input.id);
      if (existing) {
        if (existing.title === input.title && existing.body === input.body && tagsEqual(existing.tags, input.tags)) {
          return { status: 200, snippet: copySnippet(existing) };
        }
        throw new AppError(409, 'A snippet with this ID already exists with different content.');
      }

      this.assertCanIncrementRevision();
      const now = new Date().toISOString();
      const snippet: Snippet = {
        id: input.id,
        title: input.title,
        body: input.body,
        tags: input.tags,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        revision: this.state.nextRevision,
      };
      const candidate: AppState = {
        ...this.state,
        nextRevision: this.state.nextRevision + 1,
        snippets: [...this.state.snippets, snippet],
      };
      await this.writeState(candidate);
      return { status: 201, snippet: copySnippet(snippet) };
    });
  }

  patchSnippet(id: string, raw: unknown): Promise<Snippet> {
    return this.enqueue(async () => {
      this.assertWritable();
      const patch: PatchInput = validatePatchInput(raw);
      const index = this.state.snippets.findIndex((entry) => entry.id === id);
      if (index === -1) throw new AppError(404, 'Snippet not found.');
      const current = this.state.snippets[index];

      const title = patch.title !== undefined ? patch.title : current.title;
      const body = patch.body !== undefined ? patch.body : current.body;
      const tags = patch.tags !== undefined ? patch.tags : current.tags;
      const pinned = patch.pinned !== undefined ? patch.pinned : current.pinned;
      const contentChanged = title !== current.title || body !== current.body || !tagsEqual(tags, current.tags);
      const pinnedChanged = pinned !== current.pinned;

      if (!contentChanged && !pinnedChanged) return copySnippet(current);
      if (contentChanged) this.assertCanIncrementRevision();

      const now = new Date().toISOString();
      const revision = contentChanged ? this.state.nextRevision : current.revision;
      const updatedAt = contentChanged ? now : current.updatedAt;
      const nextRevision = contentChanged ? this.state.nextRevision + 1 : this.state.nextRevision;
      const updated: Snippet = { ...current, title, body, tags, pinned, revision, updatedAt };
      const snippets = [...this.state.snippets];
      snippets[index] = updated;
      const candidate: AppState = { ...this.state, nextRevision, snippets };
      await this.writeState(candidate);
      return copySnippet(updated);
    });
  }

  deleteSnippet(id: string): Promise<void> {
    return this.enqueue(async () => {
      this.assertWritable();
      const index = this.state.snippets.findIndex((entry) => entry.id === id);
      if (index === -1) throw new AppError(404, 'Snippet not found.');
      const snippets = this.state.snippets.filter((entry) => entry.id !== id);
      const candidate: AppState = { ...this.state, snippets };
      await this.writeState(candidate);
    });
  }

  getScratchpad(): string {
    return this.state.scratchpad;
  }

  setScratchpad(raw: unknown): Promise<string> {
    return this.enqueue(async () => {
      this.assertWritable();
      const content = validateScratchpadInput(raw);
      if (content === this.state.scratchpad) return content;
      const candidate: AppState = { ...this.state, scratchpad: content };
      await this.writeState(candidate);
      return content;
    });
  }

  exportDocument(options: { tag?: string } = {}): ExportDocument {
    this.assertWritable();
    return createExportDocument(this.state, new Date().toISOString(), options.tag);
  }

  previewImport(
    raw: unknown,
    options: { mode?: ImportMode; scratchpadPolicy?: ScratchpadPolicy } = {},
  ): Promise<ImportPreviewResult> {
    return this.enqueue(async () => {
      this.assertWritable();
      assertSafeJsonStructure(raw);
      const mode = options.mode ?? 'replace';
      const scratchpadPolicy = options.scratchpadPolicy ?? 'keep';
      const incoming = validateImportDocument(raw, { allowDuplicateIds: mode === 'merge' });
      const plan = computeMergePlan(this.state, incoming, mode, scratchpadPolicy, new Date().toISOString());
      const estimatedBytes =
        Buffer.byteLength(JSON.stringify(plan.nextState), 'utf8') + exportEnvelopeOverheadBytes();
      if (estimatedBytes > MAX_STATE_BYTES) {
        throw new AppError(413, 'Data exceeds the 5 MiB limit. Remove some content and try again.');
      }
      return {
        valid: true,
        creates: plan.creates,
        updates: plan.updates,
        skipped: plan.skipped,
        conflicts: plan.conflicts,
        estimatedBytes,
      };
    });
  }

  importDocument(
    raw: unknown,
    options: { mode?: ImportMode; scratchpadPolicy?: ScratchpadPolicy } = {},
  ): Promise<ImportResult> {
    return this.enqueue(async () => {
      this.assertWritable();
      assertSafeJsonStructure(raw);
      const mode = options.mode ?? 'replace';
      const scratchpadPolicy = options.scratchpadPolicy ?? 'keep';
      const incoming = validateImportDocument(raw, { allowDuplicateIds: mode === 'merge' });
      const plan = computeMergePlan(this.state, incoming, mode, scratchpadPolicy, new Date().toISOString());
      await this.writeState(plan.nextState);
      if (mode === 'merge') {
        return {
          ok: true,
          creates: plan.creates,
          updates: plan.updates,
          skipped: plan.skipped,
          conflicts: plan.conflicts,
        };
      }
      return { ok: true };
    });
  }
}

export async function openStore(dataFile: string): Promise<Store> {
  return Store.open(dataFile);
}
