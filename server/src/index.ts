import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openDb } from './db.js';
import { EventBus } from './events.js';
import { Executor } from './executor.js';
import { seedDemoPipelines } from './seed.js';
import { Store } from './store.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const env = (key: string, fallback: string) => process.env[key] ?? fallback;

const PORT = Number(env('PORT', '3000'));
const DB_PATH = path.resolve(env('DB_PATH', path.join(repoRoot, 'data/orchestrator.db')));
const STATIC_DIR = path.resolve(env('WEB_DIST', path.join(repoRoot, 'web/dist')));

const db = openDb(DB_PATH);
const store = new Store(db);
const bus = new EventBus();
const executor = new Executor(store, bus, {
  maxConcurrentTasks: Number(env('MAX_CONCURRENT_TASKS', '8')),
  maxConcurrentRuns: Number(env('MAX_CONCURRENT_RUNS', '4')),
});

if (env('SEED_DEMO', 'true') !== 'false') {
  const n = seedDemoPipelines(store, `http://127.0.0.1:${PORT}`);
  if (n) console.info(`[seed] created ${n} demo pipelines`);
}

const app = createApp({ store, executor, bus, staticDir: STATIC_DIR });
const server = app.listen(PORT, () => {
  console.info(`[server] listening on http://localhost:${PORT}  (db: ${DB_PATH})`);
  executor.start();
});
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') console.error(`[server] port ${PORT} is already in use — set PORT=<other> and retry`);
  else console.error('[server] failed to start', err);
  db.close();
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[server] ${signal} received, shutting down`);
  server.closeAllConnections?.();
  server.close();
  await executor.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => console.error('[server] unhandled rejection', e));
