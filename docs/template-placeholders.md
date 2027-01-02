# Template Placeholders & Scratchpad Insertion

Snippets can contain `{{name}}` and `{{name:default}}` placeholders that are resolved in a modal dialog before inserting the resulting text into the Scratchpad.

## Placeholder Syntax

- `{{name}}` — prompts for a value for `name` (empty initial value).
- `{{name:default}}` — prompts for `name` with `default` pre-filled in the input.
- Placeholder names cannot contain whitespace, `{`, `}`, or `:`. Malformed braces such as `{{}}`, `{{a b}}`, or `{single}` are left untouched as literal text.
- Duplicate placeholder names in the same snippet are prompted only once (in order of first appearance), and all occurrences receive the submitted value. If an earlier occurrence has no default and a later one specifies `:default`, that default is used.
- Submitting an empty value falls back to the inline default if present, or `""` otherwise.
- Substitution is single-pass (`src/template.ts`), so `{{...}}` sequences inside a user-provided value are not re-evaluated, and placeholder lookup uses `Map` so prototype keys such as `__proto__` or `constructor` are handled safely.

## Inserting into the Scratchpad

There are two ways to insert a snippet:

1. **Editor button (`Insert into Scratchpad`)** in `src/components/SnippetEditor.tsx`:
   - Uses the current unsaved body in the editor.
   - Disabled when storage is degraded/read-only or while loading/saving.
2. **Keyboard shortcut (`Ctrl+Enter` / `Cmd+Enter`)** in `src/components/Scratchpad.tsx`:
   - Scoped exclusively to the Scratchpad textarea (ignored in other inputs such as the snippet editor or search bar).
   - Inserts the currently selected snippet. If no snippet is selected, displays a non-blocking `"Select a snippet first."` notice without modifying the Scratchpad.

### Placeholder Modal (`PlaceholderModal`)

- If the snippet contains no valid placeholders, text is inserted into the Scratchpad immediately without opening a dialog.
- Otherwise, `src/components/PlaceholderModal.tsx` opens an accessible modal (`role="dialog"`, `aria-modal="true"`) titled **"Fill template placeholders"**, focuses the first input, and restores focus to the triggering element on close.
- Pressing `Escape` or clicking **Cancel** closes the modal without modifying the Scratchpad or triggering an autosave.

### Cursor-Aware Insertion & Autosave

- If a cursor position or selection range was placed in the Scratchpad textarea, the substituted text is spliced at that range (even across modal focus changes, tracked via `selectionRef` in `src/components/Scratchpad.tsx`).
- If no cursor was placed, the text is appended to the Scratchpad with a separating `\n` when the Scratchpad is non-empty and does not already end with `\n`. Empty substituted results append nothing.
- Insertion triggers the Scratchpad's debounced `PUT /api/scratchpad` autosave and updates the debounced Markdown preview via `src/markdown.ts` (`html: false`, unsafe URL schemes blocked).
- Plain **Copy** in `SnippetEditor` continues to copy the raw snippet body with `{{...}}` placeholders intact.

## Troubleshooting

- **Malformed braces are not prompted or replaced (e.g., `{{}}`, `{{a b}}`, `{{:default}}`, `{single}`, `{{ unclosed`):**
  `extractPlaceholders` and `substitutePlaceholders` in `src/template.ts` only match `/\{\{([^\s{}:]+)(?::([^{}]*))?\}\}/g`. Sequences with an empty name (`{{}}`, `{{:default}}`), whitespace in the name (`{{a b}}`), single or unclosed braces (`{single}`, `{{ unclosed`), or braces inside a default value are ignored during extraction and left untouched as literal text. If a snippet has no valid placeholders, `PlaceholderModal` is skipped and the snippet is inserted verbatim.
- **Prototype-related placeholder names (e.g., `{{__proto__}}`, `{{constructor}}`, `{{prototype}}`, `{{toString}}`):**
  `src/template.ts` stores extracted definitions, defaults, and submitted values in `Map` instances rather than plain objects. Because `Map` keys do not collide with `Object.prototype` properties and `Map.set` cannot mutate `Object.prototype`, prototype-like names are prompted and substituted like any other placeholder without prototype pollution.

## Key Files

- `src/template.ts` — `extractPlaceholders` and `substitutePlaceholders`
- `src/components/PlaceholderModal.tsx` — modal prompt for placeholder values
- `src/components/SnippetEditor.tsx` — `Insert into Scratchpad` button
- `src/components/Scratchpad.tsx` — `insertText` handle, selection tracking, and `Ctrl/Cmd+Enter` shortcut
- `src/App.tsx` — coordinates `PlaceholderModal`, `SnippetEditor`, and `Scratchpad`
- `tests/template.test.ts` — unit tests for placeholder parsing and substitution
- `tests/template-insertion.test.tsx` — UI integration tests for modal, insertion, shortcut, and autosave
