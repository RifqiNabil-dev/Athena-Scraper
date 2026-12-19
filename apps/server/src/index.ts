import { env } from './config/env.js';
import { ensureDataDirs, paths } from './config/paths.js';
import { initDatabase } from './db/index.js';
import { createApp } from './app.js';

ensureDataDirs();
initDatabase();

const app = createApp();

app.listen(env.PORT, () => {
  console.log(`[athena-scraper] Server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
  console.log(`[athena-scraper] Data directory: ${paths.dataDir}`);
});
