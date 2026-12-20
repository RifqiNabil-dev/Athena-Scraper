import fs from 'node:fs';
import { count, eq } from 'drizzle-orm';
import { schedule, validate, type ScheduledTask } from 'node-cron';
import { z } from 'zod';
import { startGeminiAnalyzeJobWithCompletion } from '../ai/geminiWebAutomator.js';
import {
  clampAnalyzeLimit,
  DEFAULT_ANALYZE_LIMIT,
  MAX_ANALYZE_LIMIT,
  MIN_ANALYZE_LIMIT,
} from '../ai/promptBuilder.js';
import { env } from '../config/env.js';
import { ensureDataDirs, paths } from '../config/paths.js';
import { db, rawPosts } from '../db/index.js';
import { type PlayStoreSort } from '../scrapers/playstore.js';
import {
  SOCIAL_MAX_ITEMS_CAP,
  type ThreadsSort,
  type XSort,
  type XTimeFilter,
} from '../scrapers/playwrightSocial.js';
import { buildRedditSearchQuery, parseSubreddits } from '../scrapers/reddit.js';
import { getBrowserLockState, type BrowserLockState } from './browserLock.js';
import {
  emitJobLog,
  startScrapeJobWithCompletion,
  type RunJobInput,
} from './jobRunner.js';

export type SchedulerSource = 'playstore' | 'reddit' | 'threads' | 'x';
export type SchedulerRunStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface SchedulerConfig {
  enabled: boolean;
  cronExpression: string;
  timezone: string;
  source: SchedulerSource;
  target: string;
  playstoreMode: 'auto' | 'appId' | 'search';
  playstoreSort: PlayStoreSort;
  minRating: number;
  maxRating: number;
  lang: string;
  country: string;
  redditSubreddits: string;
  redditSort: 'relevance' | 'hot' | 'top' | 'new' | 'comments';
  redditTimeFilter: 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
  threadsSort: ThreadsSort;
  xSort: XSort;
  xTimeFilter: XTimeFilter;
  maxItems: number;
  skipExisting: boolean;
  earlyStopOnDuplicates: boolean;
  autoAnalyze: boolean;
  analyzeLimit: number;
  lastRunAt: string | null;
  lastRunStatus: SchedulerRunStatus;
  lastRunSummary: string | null;
  lastScrapeJobId: number | null;
  lastAnalyzeJobId: number | null;
  updatedAt: string;
}

export interface SchedulerRuntimeInfo {
  taskScheduled: boolean;
  isRunning: boolean;
  nextRunAt: string | null;
  configPath: string;
  browserLock: BrowserLockState;
}

export interface SchedulerState {
  data: SchedulerConfig;
  runtime: SchedulerRuntimeInfo;
}

export class SchedulerValidationError extends Error {
  public readonly flattened: z.typeToFlattenedError<unknown>;

  constructor(message: string, flattened: z.typeToFlattenedError<unknown>) {
    super(message);
    this.name = 'SchedulerValidationError';
    this.flattened = flattened;
  }
}

export const DEFAULT_CRON_EXPRESSION = '0 9 * * 1';

function resolveDefaultTimezone(): string {
  const tz = process.env.TZ?.trim();
  if (tz && isValidTimezone(tz)) {
    return tz;
  }
  return 'Asia/Jakarta';
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function createDefaultSchedulerConfig(): SchedulerConfig {
  return {
    enabled: false,
    cronExpression: DEFAULT_CRON_EXPRESSION,
    timezone: resolveDefaultTimezone(),
    source: 'playstore',
    target: 'aplikasi kasir umkm',
    playstoreMode: 'auto',
    playstoreSort: 'newest',
    minRating: 1,
    maxRating: 3,
    lang: 'id',
    country: 'id',
    redditSubreddits: 'indonesia,androidapps,apps,saas',
    redditSort: 'new',
    redditTimeFilter: 'week',
    threadsSort: 'recent',
    xSort: 'latest',
    xTimeFilter: 'all',
    maxItems: 50,
    skipExisting: true,
    earlyStopOnDuplicates: true,
    autoAnalyze: true,
    analyzeLimit: DEFAULT_ANALYZE_LIMIT,
    lastRunAt: null,
    lastRunStatus: 'idle',
    lastRunSummary: null,
    lastScrapeJobId: null,
    lastAnalyzeJobId: null,
    updatedAt: new Date().toISOString(),
  };
}

const schedulerEditableSchema = z.object({
  enabled: z.boolean(),
  cronExpression: z.string().trim().min(1, 'Ekspresi cron wajib diisi.'),
  timezone: z.string().trim().min(1, 'Timezone wajib diisi.'),
  source: z.enum(['playstore', 'reddit', 'threads', 'x']),
  target: z.string().trim(),
  playstoreMode: z.enum(['auto', 'appId', 'search']),
  playstoreSort: z.enum(['newest', 'helpfulness', 'rating']),
  minRating: z.coerce.number().int().min(1).max(5),
  maxRating: z.coerce.number().int().min(1).max(5),
  lang: z.string().trim().min(2).max(10),
  country: z.string().trim().min(2).max(10),
  redditSubreddits: z.string().trim(),
  redditSort: z.enum(['relevance', 'hot', 'top', 'new', 'comments']),
  redditTimeFilter: z.enum(['hour', 'day', 'week', 'month', 'year', 'all']),
  threadsSort: z.enum(['recent', 'top']),
  xSort: z.enum(['latest', 'top']),
  xTimeFilter: z.enum(['all', 'day', 'week', 'month', 'year']),
  maxItems: z.coerce.number().int().min(1).max(500),
  skipExisting: z.boolean(),
  earlyStopOnDuplicates: z.boolean(),
  autoAnalyze: z.boolean(),
  analyzeLimit: z.coerce.number().int().min(MIN_ANALYZE_LIMIT).max(MAX_ANALYZE_LIMIT),
});

const schedulerPatchSchema = schedulerEditableSchema.partial();

const schedulerFullEditableSchema = schedulerEditableSchema.superRefine((data, ctx) => {
  if (!validate(data.cronExpression)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cronExpression'],
      message: 'Ekspresi cron tidak valid (contoh mingguan: 0 9 * * 1).',
    });
  }

  if (!isValidTimezone(data.timezone)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['timezone'],
      message: `Timezone tidak valid: "${data.timezone}". Contoh: Asia/Jakarta.`,
    });
  }

  if (data.minRating > data.maxRating) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['minRating'],
      message: 'minRating tidak boleh lebih besar dari maxRating.',
    });
  }

  if (data.source === 'playstore' || data.source === 'threads' || data.source === 'x') {
    if (!data.target.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message: 'Target / keyword pencarian wajib diisi untuk sumber yang dipilih.',
      });
    }
  } else {
    const subs = parseSubreddits(data.redditSubreddits);
    const queryStr = buildRedditSearchQuery(data.target);
    if (subs.length === 0 && !queryStr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message: 'Reddit memerlukan minimal satu komunitas Reddit atau keyword pencarian.',
      });
    }
  }
});

let currentConfig: SchedulerConfig | null = null;
let activeTask: ScheduledTask | null = null;
let isExecuting = false;

function writeConfigToDisk(config: SchedulerConfig): void {
  ensureDataDirs();
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const tmpFile = `${paths.schedulerFile}.tmp`;
  try {
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, paths.schedulerFile);
  } catch {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup error
    }
    fs.writeFileSync(paths.schedulerFile, payload, 'utf8');
  }
}

function loadConfigFromDisk(): SchedulerConfig {
  ensureDataDirs();
  const defaults = createDefaultSchedulerConfig();

  if (!fs.existsSync(paths.schedulerFile)) {
    writeConfigToDisk(defaults);
    return defaults;
  }

  try {
    const rawText = fs.readFileSync(paths.schedulerFile, 'utf8');
    const parsedJson = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsedJson || typeof parsedJson !== 'object') {
      writeConfigToDisk(defaults);
      return defaults;
    }

    // Safely migrate/clamp legacy analyzeLimit (e.g. 50 or 100) to [MIN_ANALYZE_LIMIT, MAX_ANALYZE_LIMIT]
    // before Zod validation so other scheduler settings are preserved without resetting.
    const diskCandidate: Record<string, unknown> = { ...parsedJson };
    let migratedAnalyzeLimit = false;
    if (diskCandidate.analyzeLimit !== undefined) {
      const rawLimitNum = Number(diskCandidate.analyzeLimit);
      const clampedLimit = Number.isFinite(rawLimitNum)
        ? clampAnalyzeLimit(rawLimitNum)
        : defaults.analyzeLimit;
      if (clampedLimit !== diskCandidate.analyzeLimit) {
        migratedAnalyzeLimit = true;
      }
      diskCandidate.analyzeLimit = clampedLimit;
    }

    let migratedSkipExisting = false;
    if (typeof diskCandidate.skipExisting !== 'boolean') {
      diskCandidate.skipExisting = defaults.skipExisting;
      migratedSkipExisting = true;
    }

    let migratedEarlyStopOnDuplicates = false;
    if (typeof diskCandidate.earlyStopOnDuplicates !== 'boolean') {
      diskCandidate.earlyStopOnDuplicates = defaults.earlyStopOnDuplicates;
      migratedEarlyStopOnDuplicates = true;
    }

    let migratedSortFields = false;
    if (
      diskCandidate.playstoreSort !== 'newest' &&
      diskCandidate.playstoreSort !== 'helpfulness' &&
      diskCandidate.playstoreSort !== 'rating'
    ) {
      diskCandidate.playstoreSort = defaults.playstoreSort;
      migratedSortFields = true;
    }
    if (diskCandidate.threadsSort !== 'recent' && diskCandidate.threadsSort !== 'top') {
      diskCandidate.threadsSort = defaults.threadsSort;
      migratedSortFields = true;
    }
    if (diskCandidate.xSort !== 'latest' && diskCandidate.xSort !== 'top') {
      diskCandidate.xSort = defaults.xSort;
      migratedSortFields = true;
    }
    if (
      diskCandidate.xTimeFilter !== 'all' &&
      diskCandidate.xTimeFilter !== 'day' &&
      diskCandidate.xTimeFilter !== 'week' &&
      diskCandidate.xTimeFilter !== 'month' &&
      diskCandidate.xTimeFilter !== 'year'
    ) {
      diskCandidate.xTimeFilter = defaults.xTimeFilter;
      migratedSortFields = true;
    }

    const patchParsed = schedulerPatchSchema.safeParse(diskCandidate);
    const definedPatchData = patchParsed.success
      ? Object.fromEntries(
          Object.entries(patchParsed.data).filter(([, value]) => value !== undefined)
        )
      : {};
    const mergedEditable = {
      enabled: defaults.enabled,
      cronExpression: defaults.cronExpression,
      timezone: defaults.timezone,
      source: defaults.source,
      target: defaults.target,
      playstoreMode: defaults.playstoreMode,
      playstoreSort: defaults.playstoreSort,
      minRating: defaults.minRating,
      maxRating: defaults.maxRating,
      lang: defaults.lang,
      country: defaults.country,
      redditSubreddits: defaults.redditSubreddits,
      redditSort: defaults.redditSort,
      redditTimeFilter: defaults.redditTimeFilter,
      threadsSort: defaults.threadsSort,
      xSort: defaults.xSort,
      xTimeFilter: defaults.xTimeFilter,
      maxItems: defaults.maxItems,
      skipExisting: defaults.skipExisting,
      earlyStopOnDuplicates: defaults.earlyStopOnDuplicates,
      autoAnalyze: defaults.autoAnalyze,
      analyzeLimit: defaults.analyzeLimit,
      ...definedPatchData,
    };

    const validated = schedulerFullEditableSchema.safeParse(mergedEditable);
    const editable = validated.success ? validated.data : {
      enabled: defaults.enabled,
      cronExpression: defaults.cronExpression,
      timezone: defaults.timezone,
      source: defaults.source,
      target: defaults.target,
      playstoreMode: defaults.playstoreMode,
      playstoreSort: defaults.playstoreSort,
      minRating: defaults.minRating,
      maxRating: defaults.maxRating,
      lang: defaults.lang,
      country: defaults.country,
      redditSubreddits: defaults.redditSubreddits,
      redditSort: defaults.redditSort,
      redditTimeFilter: defaults.redditTimeFilter,
      threadsSort: defaults.threadsSort,
      xSort: defaults.xSort,
      xTimeFilter: defaults.xTimeFilter,
      maxItems: defaults.maxItems,
      skipExisting: defaults.skipExisting,
      earlyStopOnDuplicates: defaults.earlyStopOnDuplicates,
      autoAnalyze: defaults.autoAnalyze,
      analyzeLimit: defaults.analyzeLimit,
    };

    const clampedMaxItems =
      editable.source === 'threads' || editable.source === 'x'
        ? Math.min(SOCIAL_MAX_ITEMS_CAP, editable.maxItems)
        : editable.maxItems;

    const rawStatus = parsedJson.lastRunStatus;
    const restoredStatus: SchedulerRunStatus =
      rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'idle'
        ? rawStatus
        : 'idle';

    const restored: SchedulerConfig = {
      ...editable,
      maxItems: clampedMaxItems,
      lastRunAt: typeof parsedJson.lastRunAt === 'string' ? parsedJson.lastRunAt : null,
      lastRunStatus: restoredStatus,
      lastRunSummary:
        typeof parsedJson.lastRunSummary === 'string' ? parsedJson.lastRunSummary : null,
      lastScrapeJobId:
        typeof parsedJson.lastScrapeJobId === 'number' && Number.isInteger(parsedJson.lastScrapeJobId)
          ? parsedJson.lastScrapeJobId
          : null,
      lastAnalyzeJobId:
        typeof parsedJson.lastAnalyzeJobId === 'number' && Number.isInteger(parsedJson.lastAnalyzeJobId)
          ? parsedJson.lastAnalyzeJobId
          : null,
      updatedAt:
        typeof parsedJson.updatedAt === 'string' ? parsedJson.updatedAt : defaults.updatedAt,
    };

    // Rewrite normalized file if startup reset a stale 'running' state or migrated legacy fields
    if (
      rawStatus === 'running' ||
      migratedAnalyzeLimit ||
      migratedSkipExisting ||
      migratedEarlyStopOnDuplicates ||
      migratedSortFields
    ) {
      writeConfigToDisk(restored);
    }

    return restored;
  } catch {
    writeConfigToDisk(defaults);
    return defaults;
  }
}

function ensureLoadedConfig(): SchedulerConfig {
  if (!currentConfig) {
    currentConfig = loadConfigFromDisk();
  }
  return currentConfig;
}

function stopActiveTask(): void {
  if (!activeTask) return;
  const taskToStop = activeTask;
  activeTask = null;
  try {
    void taskToStop.stop();
  } catch {
    // Ignore stop error
  }
  try {
    if (typeof taskToStop.destroy === 'function') {
      void taskToStop.destroy();
    }
  } catch {
    // Ignore destroy error
  }
}

function syncCronTask(config: SchedulerConfig): void {
  stopActiveTask();

  if (!config.enabled) {
    return;
  }

  activeTask = schedule(
    config.cronExpression,
    () => {
      void executeScheduledRun('cron');
    },
    {
      timezone: config.timezone,
      noOverlap: true,
      name: 'athena-scraper-scheduler',
    }
  );
}

function getNextRunIso(task: ScheduledTask | null): string | null {
  if (!task) return null;
  try {
    if (typeof task.getNextRun === 'function') {
      const next = task.getNextRun();
      if (next instanceof Date && !Number.isNaN(next.getTime())) {
        return next.toISOString();
      }
    }
  } catch {
    // Ignore next-run computation error
  }
  return null;
}

function buildRunJobInputFromConfig(config: SchedulerConfig): RunJobInput {
  if (config.source === 'playstore') {
    return {
      source: 'playstore',
      target: config.target.trim(),
      mode: config.playstoreMode,
      sort: config.playstoreSort,
      lang: config.lang,
      country: config.country,
      minRating: config.minRating,
      maxRating: config.maxRating,
      maxItems: config.maxItems,
      skipExisting: config.skipExisting,
      earlyStopOnDuplicates: config.earlyStopOnDuplicates,
    };
  }

  if (config.source === 'threads') {
    return {
      source: 'threads',
      keyword: config.target.trim(),
      sort: config.threadsSort,
      maxItems: Math.min(SOCIAL_MAX_ITEMS_CAP, config.maxItems),
      headless: env.PLAYWRIGHT_HEADLESS,
      skipExisting: config.skipExisting,
      earlyStopOnDuplicates: config.earlyStopOnDuplicates,
    };
  }

  if (config.source === 'x') {
    return {
      source: 'x',
      keyword: config.target.trim(),
      sort: config.xSort,
      timeFilter: config.xTimeFilter,
      maxItems: Math.min(SOCIAL_MAX_ITEMS_CAP, config.maxItems),
      headless: env.PLAYWRIGHT_HEADLESS,
      skipExisting: config.skipExisting,
      earlyStopOnDuplicates: config.earlyStopOnDuplicates,
    };
  }

  return {
    source: 'reddit',
    subreddits: config.redditSubreddits.trim() || undefined,
    keywords: config.target.trim() || undefined,
    sort: config.redditSort,
    timeFilter: config.redditTimeFilter,
    maxItems: config.maxItems,
    skipExisting: config.skipExisting,
    earlyStopOnDuplicates: config.earlyStopOnDuplicates,
  };
}

function persistMetadata(patch: Partial<SchedulerConfig>): SchedulerConfig {
  const cfg = ensureLoadedConfig();
  currentConfig = {
    ...cfg,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeConfigToDisk(currentConfig);
  return currentConfig;
}

export function initScheduler(): SchedulerState {
  currentConfig = loadConfigFromDisk();
  syncCronTask(currentConfig);

  if (currentConfig.enabled) {
    emitJobLog(
      null,
      'scheduler',
      `Scheduler aktif (${currentConfig.cronExpression}, tz=${currentConfig.timezone}, source=${currentConfig.source}, autoAnalyze=${currentConfig.autoAnalyze}).`,
      'info'
    );
  }

  return getSchedulerState();
}

export function stopScheduler(): void {
  stopActiveTask();
}

export function getSchedulerState(): SchedulerState {
  const config = ensureLoadedConfig();
  return {
    data: { ...config },
    runtime: {
      taskScheduled: Boolean(activeTask && config.enabled),
      isRunning: isExecuting,
      nextRunAt: config.enabled ? getNextRunIso(activeTask) : null,
      configPath: 'scheduler.json',
      browserLock: getBrowserLockState(),
    },
  };
}

export function updateSchedulerConfig(input: unknown): SchedulerState {
  const current = ensureLoadedConfig();

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SchedulerValidationError('Payload konfigurasi scheduler harus berupa objek JSON.', {
      formErrors: ['Payload konfigurasi scheduler harus berupa objek JSON.'],
      fieldErrors: {},
    });
  }

  const parsedPatch = schedulerPatchSchema.safeParse(input);
  if (!parsedPatch.success) {
    throw new SchedulerValidationError(
      'Parameter konfigurasi scheduler tidak valid.',
      parsedPatch.error.flatten()
    );
  }

  const definedPatchData = Object.fromEntries(
    Object.entries(parsedPatch.data).filter(([, value]) => value !== undefined)
  );

  const mergedEditable = {
    enabled: current.enabled,
    cronExpression: current.cronExpression,
    timezone: current.timezone,
    source: current.source,
    target: current.target,
    playstoreMode: current.playstoreMode,
    playstoreSort: current.playstoreSort,
    minRating: current.minRating,
    maxRating: current.maxRating,
    lang: current.lang,
    country: current.country,
    redditSubreddits: current.redditSubreddits,
    redditSort: current.redditSort,
    redditTimeFilter: current.redditTimeFilter,
    threadsSort: current.threadsSort,
    xSort: current.xSort,
    xTimeFilter: current.xTimeFilter,
    maxItems: current.maxItems,
    skipExisting: current.skipExisting,
    earlyStopOnDuplicates: current.earlyStopOnDuplicates,
    autoAnalyze: current.autoAnalyze,
    analyzeLimit: current.analyzeLimit,
    ...definedPatchData,
  };

  const validated = schedulerFullEditableSchema.safeParse(mergedEditable);
  if (!validated.success) {
    const flattened = validated.error.flatten();
    const firstFieldError = Object.values(flattened.fieldErrors).flat()[0];
    const message =
      firstFieldError ||
      flattened.formErrors[0] ||
      'Parameter konfigurasi scheduler tidak valid.';
    throw new SchedulerValidationError(message, flattened);
  }

  const clampedMaxItems =
    validated.data.source === 'threads' || validated.data.source === 'x'
      ? Math.min(SOCIAL_MAX_ITEMS_CAP, validated.data.maxItems)
      : validated.data.maxItems;

  const updated: SchedulerConfig = {
    ...current,
    ...validated.data,
    maxItems: clampedMaxItems,
    updatedAt: new Date().toISOString(),
  };

  currentConfig = updated;
  writeConfigToDisk(updated);
  syncCronTask(updated);

  emitJobLog(
    null,
    'scheduler',
    updated.enabled
      ? `Konfigurasi scheduler disimpan & AKTIF (${updated.cronExpression}, tz=${updated.timezone}, source=${updated.source}, autoAnalyze=${updated.autoAnalyze}).`
      : `Konfigurasi scheduler disimpan (NONAKTIF, source=${updated.source}).`,
    'info'
  );

  return getSchedulerState();
}

export async function executeScheduledRun(
  trigger: 'cron' | 'manual' = 'cron'
): Promise<void> {
  if (isExecuting) {
    emitJobLog(
      null,
      'scheduler',
      'Eksekusi terjadwal dilewati karena run sebelumnya masih berjalan.',
      'warn'
    );
    return;
  }

  const config = { ...ensureLoadedConfig() };
  isExecuting = true;

  try {
    const startedAt = new Date().toISOString();
    persistMetadata({
      lastRunAt: startedAt,
      lastRunStatus: 'running',
      lastRunSummary: `Menjalankan scrape terjadwal (${config.source}: ${config.target || config.redditSubreddits})...`,
    });

    emitJobLog(
      null,
      'scheduler',
      `Eksekusi scheduler dimulai (trigger=${trigger}, source=${config.source}, autoAnalyze=${config.autoAnalyze}).`,
      'info'
    );

    const jobInput = buildRunJobInputFromConfig(config);
    const { job: scrapeJob, completion: scrapeCompletion } =
      startScrapeJobWithCompletion(jobInput);

    persistMetadata({
      lastScrapeJobId: scrapeJob.id,
    });

    const scrapeOutcome = await scrapeCompletion;

    if (scrapeOutcome.status === 'failed') {
      const summary = `Scrape gagal (job #${scrapeJob.id}): ${scrapeOutcome.error ?? 'Unknown error'}`;
      persistMetadata({
        lastRunStatus: 'failed',
        lastRunSummary: summary,
      });
      emitJobLog(null, 'scheduler', summary, 'error');
      return;
    }

    const insertedCount = scrapeOutcome.inserted_count ?? scrapeOutcome.items_found;
    const duplicateCount = scrapeOutcome.duplicate_count ?? 0;

    if (!config.autoAnalyze) {
      const summary = `Scrape selesai (job #${scrapeJob.id}): +${insertedCount} post baru, ${duplicateCount} duplikat dilewati.`;
      persistMetadata({
        lastRunStatus: 'completed',
        lastRunSummary: summary,
      });
      emitJobLog(null, 'scheduler', summary, 'success');
      return;
    }

    const [pendingRow] = db
      .select({ value: count() })
      .from(rawPosts)
      .where(eq(rawPosts.is_analyzed, false))
      .all();
    const pendingCount = pendingRow?.value ?? 0;

    if (pendingCount === 0) {
      const summary = `Scrape selesai (job #${scrapeJob.id}, +${insertedCount} post baru). Tidak ada post pending untuk dianalisis Gemini Web.`;
      persistMetadata({
        lastRunStatus: 'completed',
        lastRunSummary: summary,
      });
      emitJobLog(null, 'scheduler', summary, 'info');
      return;
    }

    emitJobLog(
      null,
      'scheduler',
      `Scrape selesai (+${insertedCount} baru). Menjalankan auto-analyze Gemini Web untuk ${pendingCount} post pending (limit=${config.analyzeLimit}, menghormati browserLock)...`,
      'info'
    );

    const { job: analyzeJob, completion: analyzeCompletion } =
      startGeminiAnalyzeJobWithCompletion({
        limit: config.analyzeLimit,
        headless: env.PLAYWRIGHT_HEADLESS,
      });

    persistMetadata({
      lastAnalyzeJobId: analyzeJob.id,
    });

    const analyzeOutcome = await analyzeCompletion;

    if (analyzeOutcome.status === 'failed') {
      const summary = `Scrape selesai (+${insertedCount} post baru), tetapi auto-analyze Gemini gagal (job #${analyzeJob.id}): ${analyzeOutcome.error ?? 'Unknown error'}`;
      persistMetadata({
        lastRunStatus: 'failed',
        lastRunSummary: summary,
      });
      emitJobLog(null, 'scheduler', summary, 'error');
      return;
    }

    const summary = `Scrape selesai (+${insertedCount} post baru) & Gemini Web menganalisis ${analyzeOutcome.items_found} post (job #${analyzeJob.id}).`;
    persistMetadata({
      lastRunStatus: 'completed',
      lastRunSummary: summary,
    });
    emitJobLog(null, 'scheduler', summary, 'success');
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const summary = `Eksekusi scheduler gagal: ${errMsg}`;
    persistMetadata({
      lastRunStatus: 'failed',
      lastRunSummary: summary,
    });
    emitJobLog(null, 'scheduler', summary, 'error');
  } finally {
    isExecuting = false;
  }
}
