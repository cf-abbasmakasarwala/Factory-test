# Factory-test

A small local Markdown Snippets & Scratchpad app for exercising the software factory end to end.

## Install and run

```bash
npm install
npm run build
npm start
```

Open `http://127.0.0.1:5174`. The server binds to loopback only and serves the built UI and `/api` from one process. Set `PORT` to change the port and `DATA_FILE` to change the data file path.

## Development

Run the API and the Vite dev server in two terminals:

```bash
npm run dev:server
npm run dev
```

Open the Vite URL (default `http://localhost:5173`). The Vite proxy sends `/api` to `http://127.0.0.1:${PORT:-5174}` and rewrites `Host` and `Origin` to match the API's loopback checks.

## Data and limits

Snippets and the scratchpad are stored in `data/app-data.json` (created on first write). Writes are serialized and use a temporary file plus rename. If the data file is corrupt or unreadable, the server starts in degraded read-only mode and the UI shows a warning until the file is fixed and the server restarted.

- Title: 1–200 characters after trimming.
- Body: 1–100,000 characters, not whitespace-only.
- Tags: up to 20 tags, each up to 50 characters after trimming.
- Import file and total stored state: at most 5 MiB.
- Export/import format: JSON version 1 with `version`, `exportedAt`, `nextRevision`, `snippets` and `scratchpad`.

## API hardening

The local API accepts only `127.0.0.1:<port>` or `localhost:<port>` hosts and same-origin `Origin` headers when present. Mutating requests require `application/json`, no CORS headers are sent, and static files resolve only inside `dist/`.

## Test

```bash
npm run typecheck
npm test
```
