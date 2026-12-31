import * as http from 'node:http';
import * as path from 'node:path';
import { createApp } from './app';
import { openStore } from './store';

async function main(): Promise<void> {
  const port = process.env.PORT === undefined ? 5174 : Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535.');
  }
  const dataFile = path.resolve(process.env.DATA_FILE ?? 'data/app-data.json');
  const distDir = path.resolve('dist');
  const store = await openStore(dataFile);
  const server = http.createServer(createApp({ store, distDir }));
  server.on('error', (error) => {
    console.error('Server error:', error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    console.log(`Listening on http://127.0.0.1:${actualPort}`);
    const status = store.status();
    if (!status.ok) {
      console.warn('Data file is unreadable or invalid. Running in read-only mode.');
    }
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
