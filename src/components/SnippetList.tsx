import { useMemo, useState } from 'react';
import type { Snippet } from '../api';

interface SnippetListProps {
  snippets: Snippet[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  newDisabled?: boolean;
}

function formatEdited(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SnippetList({ snippets, selectedId, onSelect, onNew, newDisabled = false }: SnippetListProps) {
  const [query, setQuery] = useState('');
  const trimmedQuery = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (trimmedQuery.length === 0) return snippets;
    return snippets.filter((snippet) => {
      if (snippet.title.toLowerCase().includes(trimmedQuery)) return true;
      if (snippet.body.toLowerCase().includes(trimmedQuery)) return true;
      return snippet.tags.some((tag) => tag.toLowerCase().includes(trimmedQuery));
    });
  }, [snippets, trimmedQuery]);

  return (
    <section className="snippets-list" aria-label="Snippets">
      <div className="section-header">
        <h2>Snippets</h2>
        <button type="button" className="btn btn-primary" onClick={onNew} disabled={newDisabled}>
          + New snippet
        </button>
      </div>

      <label className="search-field">
        <span className="field-label">Search snippets</span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search title, body or tags"
          aria-label="Search snippets"
        />
      </label>

      {snippets.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">No snippets yet</p>
          <p className="empty-copy">Create your first Markdown snippet to get started.</p>
          <button type="button" className="btn btn-secondary" onClick={onNew} disabled={newDisabled}>
            New snippet
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">No snippets match &quot;{query}&quot;</p>
          <button type="button" className="btn btn-text" onClick={() => setQuery('')}>
            Clear search
          </button>
        </div>
      ) : (
        <ul className="snippet-items">
          {filtered.map((snippet) => {
            const selected = snippet.id === selectedId;
            return (
              <li key={snippet.id}>
                <button
                  type="button"
                  className={`snippet-row${selected ? ' is-selected' : ''}`}
                  onClick={() => onSelect(snippet.id)}
                  aria-current={selected ? 'true' : undefined}
                >
                  <span className="snippet-row-top">
                    <span className="snippet-title">{snippet.title}</span>
                    {snippet.pinned && <span className="pin-badge">Pinned</span>}
                  </span>
                  {snippet.tags.length > 0 && (
                    <span className="tag-list">
                      {snippet.tags.map((tag) => (
                        <span className="tag-chip" key={tag}>
                          {tag}
                        </span>
                      ))}
                    </span>
                  )}
                  <span className="snippet-meta">
                    Edited <time dateTime={snippet.updatedAt}>{formatEdited(snippet.updatedAt)}</time>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
