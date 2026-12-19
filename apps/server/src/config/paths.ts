import fs from 'node:fs';
import path from 'node:path';
import { env, REPO_ROOT } from './env.js';

export type BrowserPlatform = 'gemini' | 'threads' | 'x' | 'reddit';

const dataDir = path.resolve(REPO_ROOT, env.DATA_DIR);

export const paths = {
  repoRoot: REPO_ROOT,
  dataDir,
  dbFile: path.join(dataDir, 'app.db'),
  schedulerFile: path.join(dataDir, 'scheduler.json'),
  browserProfileDir: path.join(dataDir, 'browser-profile'),
  webDistDir: path.resolve(REPO_ROOT, 'apps', 'web', 'dist'),
} as const;

export function ensureDataDirs(): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.browserProfileDir, { recursive: true });
}

export function resolveBrowserProfilePath(platform: BrowserPlatform): string {
  return path.join(paths.browserProfileDir, platform);
}

export function getBrowserProfilePath(platform: BrowserPlatform): string {
  const profileDir = resolveBrowserProfilePath(platform);
  fs.mkdirSync(profileDir, { recursive: true });
  return profileDir;
}
