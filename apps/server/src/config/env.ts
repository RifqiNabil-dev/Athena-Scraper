import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Both apps/server/src/config and apps/server/dist/config are 4 levels below REPO_ROOT.
export const REPO_ROOT = path.resolve(__dirname, '../../../..');

dotenv.config({ path: path.join(REPO_ROOT, '.env') });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3001),
  DATA_DIR: z.string().trim().min(1).default('./data'),
  PLAYWRIGHT_HEADLESS: z.preprocess(
    (val) => (val === undefined || val === '' ? 'true' : String(val).toLowerCase()),
    z.enum(['true', 'false']).transform((v) => v === 'true')
  ),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('Invalid environment configuration:', parsedEnv.error.flatten().fieldErrors);
  throw new Error('Failed to parse environment variables');
}

export const env = parsedEnv.data;
