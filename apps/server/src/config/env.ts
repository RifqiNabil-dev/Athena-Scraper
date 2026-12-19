import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Both apps/server/src/config and apps/server/dist/config are 4 levels below REPO_ROOT.
export const REPO_ROOT = path.resolve(__dirname, '../../../..');

dotenv.config({ path: path.join(REPO_ROOT, '.env') });

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
] as const;

export function normalizeOriginValue(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(raw?: string): string[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }

  const seen = new Set<string>();
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = normalizeOriginValue(part);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  }

  return origins.length > 0 ? origins : [...DEFAULT_ALLOWED_ORIGINS];
}

const envSchema = z.object({
  HOST: z.preprocess(
    (val) => (val === undefined || String(val).trim() === '' ? '127.0.0.1' : String(val).trim()),
    z.string().min(1)
  ),
  PORT: z.coerce.number().int().positive().default(3001),
  DATA_DIR: z.string().trim().min(1).default('./data'),
  PLAYWRIGHT_HEADLESS: z.preprocess(
    (val) => (val === undefined || val === '' ? 'true' : String(val).toLowerCase()),
    z.enum(['true', 'false']).transform((v) => v === 'true')
  ),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  ALLOWED_ORIGINS: z
    .preprocess((val) => (val === undefined ? '' : String(val).trim()), z.string())
    .transform((raw) => parseAllowedOrigins(raw)),
  ATHENA_BASIC_AUTH: z.preprocess(
    (val) => (val === undefined ? '' : String(val).trim()),
    z.string().refine(
      (val) => {
        if (val === '') return true;
        const colonIdx = val.indexOf(':');
        return colonIdx > 0 && colonIdx < val.length - 1;
      },
      { message: 'ATHENA_BASIC_AUTH must use format "username:password"' }
    )
  ),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('Invalid environment configuration:', parsedEnv.error.flatten().fieldErrors);
  throw new Error('Failed to parse environment variables');
}

export const hasCustomAllowedOrigins = Boolean(
  process.env.ALLOWED_ORIGINS &&
    process.env.ALLOWED_ORIGINS.split(',').some((item) => normalizeOriginValue(item) !== null)
);

export const env = parsedEnv.data;
