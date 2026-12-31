import { EventEmitter } from 'node:events';
import { eq } from 'drizzle-orm';
import { db, rawPosts, scrapeJobs, sqlite, type ScrapeJob } from '../db/index.js';
import {
  scrapePlayStore,
  type PlayStoreScrapeOptions,
} from '../scrapers/playstore.js';
import {
  scrapeSocial,
  type SocialScrapeOptions,
  type ThreadsSort,
  type XSort,
  type XTimeFilter,
} from '../scrapers/playwrightSocial.js';
import {
  buildRedditSearchQuery,
  parseSubreddits,
  scrapeReddit,
  type RedditScrapeOptions,
} from '../scrapers/reddit.js';
import {
  DEFAULT_EARLY_STOP_DUPLICATES,
  type LogLevel,
  type NormalizedRawPost,
  type ScrapeDedupeStats,
  type ScrapeSource,
} from '../scrapers/types.js';

export interface PlayStoreJobInput
  extends Omit<
    PlayStoreScrapeOptions,
    'onLog' | 'existingIds' | 'dedupeStats' | 'gplayClient'
  > {
  source: 'playstore';
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
  earlyStopDuplicates?: number;
}

export interface RedditJobInput
  extends Omit<RedditScrapeOptions, 'onLog' | 'existingIds' | 'dedupeStats'> {
  source: 'reddit';
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
  earlyStopDuplicates?: number;
}

export interface ThreadsJobInput
  extends Omit<
    SocialScrapeOptions,
    'platform' | 'onLog' | 'existingIds' | 'dedupeStats' | 'sort' | 'timeFilter'
  > {
  source: 'threads';
  sort?: ThreadsSort;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
  earlyStopDuplicates?: number;
}

export interface XJobInput
  extends Omit<
    SocialScrapeOptions,
    'platform' | 'onLog' | 'existingIds' | 'dedupeStats' | 'sort' | 'timeFilter'
  > {
  source: 'x';
  sort?: XSort;
  timeFilter?: XTimeFilter;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
  earlyStopDuplicates?: number;
}

export type SocialJobInput = ThreadsJobInput | XJobInput;

export type RunJobInput = PlayStoreJobInput | RedditJobInput | SocialJobInput;

export interface JobLogEntry {
  id: number;
  jobId: number | null;
  source: string;
  level: LogLevel;
  message: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

export interface JobStatusPayload {
  jobId: number;
  source: ScrapeSource | 'gemini' | string;
  status: 'running' | 'completed' | 'failed';
  items_found: number;
  inserted_count?: number;
  duplicate_count?: number;
  stopped_early?: boolean;
  error?: string;
  finished_at: string | null;
}

const MAX_GLOBAL_LOGS = 300;
const MAX_TRACKED_JOBS = 100;
const MAX_LOGS_PER_JOB = 500;

export const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(100);

let logSeq = 0;
const globalLogs: JobLogEntry[] = [];
const perJobLogs = new Map<number, JobLogEntry[]>();
const perJobTerminalStatus = new Map<number, JobStatusPayload>();

export function emitJobLog(
  jobId: number | null,
  source: string,
  message: string,
  level: LogLevel = 'info',
  meta?: Record<string, unknown>
): JobLogEntry {
  const entry: JobLogEntry = {
    id: ++logSeq,
    jobId,
    source,
    level,
    message,
    timestamp: new Date().toISOString(),
    ...(meta ? { meta } : {}),
  };

  globalLogs.push(entry);
  if (globalLogs.length > MAX_GLOBAL_LOGS) {
    globalLogs.splice(0, globalLogs.length - MAX_GLOBAL_LOGS);
  }

  if (jobId !== null) {
    let list = perJobLogs.get(jobId);
    if (!list) {
      list = [];
      perJobLogs.set(jobId, list);
      if (perJobLogs.size > MAX_TRACKED_JOBS) {
        const oldestKey = perJobLogs.keys().next().value;
        if (oldestKey !== undefined) {
          perJobLogs.delete(oldestKey);
        }
      }
    }
    list.push(entry);
    if (list.length > MAX_LOGS_PER_JOB) {
      list.splice(0, list.length - MAX_LOGS_PER_JOB);
    }
    jobEvents.emit(`job:${jobId}:log`, entry);
  }

  jobEvents.emit('global:log', entry);
  console.log(`[job#${jobId ?? 'sys'}][${source}][${level}] ${message}`);
  return entry;
}

export function emitJobStatus(payload: JobStatusPayload): void {
  if (payload.status === 'completed' || payload.status === 'failed') {
    perJobTerminalStatus.set(payload.jobId, payload);
    if (perJobTerminalStatus.size > MAX_TRACKED_JOBS) {
      const oldestKey = perJobTerminalStatus.keys().next().value;
      if (oldestKey !== undefined) {
        perJobTerminalStatus.delete(oldestKey);
      }
    }
  }
  jobEvents.emit(`job:${payload.jobId}:status`, payload);
  jobEvents.emit('global:status', payload);
}

export function getJobTerminalStatus(jobId: number): JobStatusPayload | undefined {
  return perJobTerminalStatus.get(jobId);
}

export function getJobLogs(jobId: number): JobLogEntry[] {
  return [...(perJobLogs.get(jobId) ?? [])];
}

export function getGlobalLogs(limit = 50): JobLogEntry[] {
  if (limit <= 0) return [];
  return globalLogs.slice(-limit);
}

function formatQueryOrTarget(input: RunJobInput): string {
  if (input.source === 'playstore') {
    const cleanTarget = input.target.trim();
    return input.mode === 'search' ? `search:${cleanTarget}` : cleanTarget;
  }

  if (input.source === 'threads' || input.source === 'x') {
    return input.keyword.trim() || input.source;
  }

  const subs = parseSubreddits(input.subreddits);
  const query = buildRedditSearchQuery(input.keywords, input.query);
  const parts: string[] = [];
  if (subs.length > 0) parts.push(`r/${subs.join(',')}`);
  if (query) parts.push(query);
  return parts.join(' | ') || 'reddit';
}

export function loadExistingExternalIds(source: ScrapeSource): Set<string> {
  const rows = db
    .select({ external_id: rawPosts.external_id })
    .from(rawPosts)
    .where(eq(rawPosts.source, source))
    .all();

  const existingIds = new Set<string>();
  for (const row of rows) {
    if (row.external_id) {
      existingIds.add(row.external_id);
    }
  }
  return existingIds;
}

function saveRawPostsWithDedupe(
  jobId: number,
  source: ScrapeSource,
  items: NormalizedRawPost[]
): { insertedCount: number; duplicateCount: number } {
  if (items.length === 0) {
    return { insertedCount: 0, duplicateCount: 0 };
  }

  const insertTx = sqlite.transaction((batch: NormalizedRawPost[]) => {
    let changes = 0;
    const chunkSize = 100;
    for (let i = 0; i < batch.length; i += chunkSize) {
      const chunk = batch.slice(i, i + chunkSize).map((item) => ({
        job_id: jobId,
        source,
        external_id: item.external_id,
        url: item.url,
        content: item.content,
        rating_or_score: item.rating_or_score,
        posted_at: item.posted_at,
        is_analyzed: false,
      }));

      const res = db
        .insert(rawPosts)
        .values(chunk)
        .onConflictDoNothing({ target: [rawPosts.source, rawPosts.external_id] })
        .run();

      changes += res.changes;
    }
    return changes;
  });

  const insertedCount = insertTx(items);
  return {
    insertedCount,
    duplicateCount: items.length - insertedCount,
  };
}

export function startScrapeJobWithCompletion(input: RunJobInput): {
  job: ScrapeJob;
  completion: Promise<JobStatusPayload>;
} {
  const queryOrTarget = formatQueryOrTarget(input);
  const createdAt = new Date().toISOString();

  const job = db
    .insert(scrapeJobs)
    .values({
      source: input.source,
      query_or_target: queryOrTarget,
      status: 'running',
      items_found: 0,
      created_at: createdAt,
      finished_at: null,
    })
    .returning()
    .get();

  emitJobLog(
    job.id,
    input.source,
    `Job #${job.id} started (${input.source}: ${queryOrTarget})`,
    'info'
  );
  emitJobStatus({
    jobId: job.id,
    source: input.source,
    status: 'running',
    items_found: 0,
    finished_at: null,
  });

  const completion = runJobInBackground(job.id, input);

  return { job, completion };
}

export function startScrapeJob(input: RunJobInput): ScrapeJob {
  return startScrapeJobWithCompletion(input).job;
}

async function runJobInBackground(
  jobId: number,
  input: RunJobInput
): Promise<JobStatusPayload> {
  const onLog = (
    message: string,
    level: LogLevel = 'info',
    meta?: Record<string, unknown>
  ) => {
    emitJobLog(jobId, input.source, message, level, meta);
  };

  try {
    const skipExisting = input.skipExisting !== false;
    const configuredEarlyStop =
      input.earlyStopDuplicates !== undefined && Number.isFinite(input.earlyStopDuplicates)
        ? Math.max(0, Math.trunc(input.earlyStopDuplicates))
        : DEFAULT_EARLY_STOP_DUPLICATES;
    const earlyStopDuplicates = input.earlyStopOnDuplicates ? configuredEarlyStop : 0;
    const dedupeStats: ScrapeDedupeStats = {
      skippedExisting: 0,
      stoppedEarly: false,
    };
    const existingIds = skipExisting ? loadExistingExternalIds(input.source) : undefined;

    const isChronologicalJobSort =
      input.source === 'playstore'
        ? (input.sort ?? 'newest') === 'newest'
        : input.source === 'reddit'
          ? (input.sort ?? 'new') === 'new'
          : input.source === 'threads'
            ? (input.sort ?? 'recent') === 'recent'
            : (input.sort ?? 'latest') === 'latest';

    if (skipExisting && existingIds && existingIds.size > 0) {
      const earlyStopLabel =
        earlyStopDuplicates > 0
          ? isChronologicalJobSort
            ? String(earlyStopDuplicates)
            : 'off/non-kronologis'
          : 'off/lanjut cari next post';
      onLog(
        `Smart dedupe aktif: ${existingIds.size} ID lama dimuat dari SQLite (earlyStop=${earlyStopLabel})`,
        'info'
      );
    }

    const dedupeOptions = skipExisting
      ? {
          existingIds,
          earlyStopDuplicates,
          dedupeStats,
        }
      : {};

    let items: NormalizedRawPost[];
    if (input.source === 'playstore') {
      items = await scrapePlayStore({
        target: input.target,
        mode: input.mode,
        sort: input.sort,
        lang: input.lang,
        country: input.country,
        minRating: input.minRating,
        maxRating: input.maxRating,
        ratings: input.ratings,
        maxItems: input.maxItems,
        maxApps: input.maxApps,
        ...dedupeOptions,
        onLog,
      });
    } else if (input.source === 'threads' || input.source === 'x') {
      items = await scrapeSocial({
        platform: input.source,
        keyword: input.keyword,
        sort: input.sort,
        ...(input.source === 'x' ? { timeFilter: input.timeFilter } : {}),
        maxItems: input.maxItems,
        headless: input.headless,
        minScrollDelayMs: input.minScrollDelayMs,
        maxScrollDelayMs: input.maxScrollDelayMs,
        maxScrollRounds: input.maxScrollRounds,
        ...dedupeOptions,
        onLog,
      });
    } else {
      items = await scrapeReddit({
        subreddits: input.subreddits,
        keywords: input.keywords,
        query: input.query,
        sort: input.sort,
        timeFilter: input.timeFilter,
        maxItems: input.maxItems,
        headless: input.headless,
        userAgent: input.userAgent,
        ...dedupeOptions,
        onLog,
      });
    }

    const { insertedCount, duplicateCount: dbDuplicateCount } = saveRawPostsWithDedupe(
      jobId,
      input.source,
      items
    );
    const totalDuplicateCount = dedupeStats.skippedExisting + dbDuplicateCount;

    const finishedAt = new Date().toISOString();
    db.update(scrapeJobs)
      .set({
        status: 'completed',
        items_found: items.length,
        finished_at: finishedAt,
      })
      .where(eq(scrapeJobs.id, jobId))
      .run();

    const earlyStopSuffix = dedupeStats.stoppedEarly
      ? ' (berhenti lebih awal karena bertemu duplikat beruntun)'
      : '';

    emitJobLog(
      jobId,
      input.source,
      `Job #${jobId} completed: ${items.length} found, ${insertedCount} new inserted, ${totalDuplicateCount} duplicates skipped${earlyStopSuffix}`,
      'success',
      {
        items_found: items.length,
        inserted_count: insertedCount,
        duplicate_count: totalDuplicateCount,
        skipped_existing: dedupeStats.skippedExisting,
        db_duplicates: dbDuplicateCount,
        stopped_early: dedupeStats.stoppedEarly,
      }
    );

    const completedPayload: JobStatusPayload = {
      jobId,
      source: input.source,
      status: 'completed',
      items_found: items.length,
      inserted_count: insertedCount,
      duplicate_count: totalDuplicateCount,
      stopped_early: dedupeStats.stoppedEarly,
      finished_at: finishedAt,
    };

    emitJobStatus(completedPayload);
    return completedPayload;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const finishedAt = new Date().toISOString();

    try {
      db.update(scrapeJobs)
        .set({
          status: 'failed',
          finished_at: finishedAt,
        })
        .where(eq(scrapeJobs.id, jobId))
        .run();
    } catch (dbErr) {
      console.error(`[job#${jobId}] Failed to update scrape_jobs status:`, dbErr);
    }

    emitJobLog(jobId, input.source, `Job #${jobId} failed: ${errorMessage}`, 'error');
    const failedPayload: JobStatusPayload = {
      jobId,
      source: input.source,
      status: 'failed',
      items_found: 0,
      error: errorMessage,
      finished_at: finishedAt,
    };
    emitJobStatus(failedPayload);
    return failedPayload;
  }
}
