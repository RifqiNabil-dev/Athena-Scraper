import fs from 'node:fs';
import path from 'node:path';
import { env } from './config/env.js';
import { ensureDataDirs, paths } from './config/paths.js';
import { initDatabase, sqlite } from './db/index.js';
import { initScheduler, stopScheduler } from './services/scheduler.js';
import { createApp } from './app.js';

ensureDataDirs();
initDatabase();
initScheduler();

const app = createApp();

const server = app.listen(env.PORT, env.HOST, () => {
  const displayHost = env.HOST === '0.0.0.0' ? 'localhost' : env.HOST;
  console.log(
    `[athena-scraper] Server listening on http://${displayHost}:${env.PORT} (host=${env.HOST}, env=${env.NODE_ENV})`
  );
  console.log(`[athena-scraper] Data directory: ${paths.dataDir}`);
  if (env.ATHENA_BASIC_AUTH) {
    console.log('[athena-scraper] HTTP Basic Auth protection: ENABLED (GET /api/health exempted)');
  }
  if (
    env.NODE_ENV === 'production' &&
    fs.existsSync(path.join(paths.webDistDir, 'index.html'))
  ) {
    console.log(`[athena-scraper] Serving static Web UI from ${paths.webDistDir}`);
  }
});

let shuttingDown = false;
function gracefulShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[athena-scraper] Received ${signal}, shutting down gracefully...`);
  stopScheduler();
  server.close(() => {
    try {
      sqlite.close();
    } catch {
      // Ignore close error
    }
    process.exit(0);
  });
  setTimeout(() => {
    try {
      sqlite.close();
    } catch {
      // Ignore close error
    }
    process.exit(0);
  }, 5_000).unref();
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
