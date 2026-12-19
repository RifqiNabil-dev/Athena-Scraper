import fs from 'node:fs';
import path from 'node:path';
import { env, REPO_ROOT } from './env.js';

export type BrowserPlatform = 'gemini' | 'threads' | 'x';

const dataDir = path.resolve(REPO_ROOT, env.DATA_DIR);

export const paths = {
  repoRoot: REPO_ROOT,
  dataDir,
  dbFile: path.join(dataDir, 'app.db'),
  browserProfileDir: path.join(dataDir, 'browser-profile'),
  webDistDir: path.resolve(REPO_ROOT, 'apps', 'web', 'dist'),
} as const;

export function ensureDataDirs(): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.browserProfileDir, { recursive: true });
}

export function getBrowserProfilePath(platform: BrowserPlatform): string {
  const profileDir = path.join(paths.browserProfileDir, platform);
  fs.mkdirSync(profileDir, { recursive: true });
  return profileDir;
}
