import { Router, type Response } from 'express';
import { and, count, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  appIdeas,
  db,
  painPoints,
  rawPosts,
  scrapeJobs,
  sqlite,
  type AppIdea,
  type PainPoint,
  type RawPost,
} from '../db/index.js';
import {
  DEFAULT_SOCIAL_MAX_ITEMS,
  getAllSocialProfilesStatus,
  SOCIAL_MAX_ITEMS_CAP,
} from '../scrapers/playwrightSocial.js';
import { buildRedditSearchQuery, parseSubreddits } from '../scrapers/reddit.js';
import { getBrowserLockState } from '../services/browserLock.js';
import {
  getGlobalLogs,
  getJobLogs,
  getJobTerminalStatus,
  jobEvents,
  startScrapeJob,
  type JobLogEntry,
  type JobStatusPayload,
  type RunJobInput,
} from '../services/jobRunner.js';
import {
  getSchedulerState,
  SchedulerValidationError,
  updateSchedulerConfig,
} from '../services/scheduler.js';
import { analyzeRouter } from './analyze.js';

export const apiRouter = Router();
apiRouter.use('/analyze', analyzeRouter);

const jobsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  source: z.string().trim().min(1).optional(),
  status: z.string().trim().min(1).optional(),
});

const jobIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const globalLogsStreamQuerySchema = z.object({
  replay: z.coerce.number().int().min(0).max(300).default(50),
});

const playStoreRunSchema = z.object({
  source: z.literal('playstore'),
  target: z.string().trim().optional(),
  appId: z.string().trim().optional(),
  keyword: z.string().trim().optional(),
  query: z.string().trim().optional(),
  mode: z.enum(['auto', 'appId', 'search']).optional(),
  sort: z.enum(['newest', 'helpfulness', 'rating']).default('newest'),
  lang: z.string().trim().min(2).max(10).default('id'),
  country: z.string().trim().min(2).max(10).default('id'),
  minRating: z.coerce.number().int().min(1).max(5).default(1),
  maxRating: z.coerce.number().int().min(1).max(5).default(3),
  ratings: z.array(z.coerce.number().int().min(1).max(5)).min(1).max(5).optional(),
  maxItems: z.coerce.number().int().min(1).max(500).default(50),
  maxApps: z.coerce.number().int().min(1).max(10).default(3),
  skipExisting: z.boolean().default(true),
  earlyStopOnDuplicates: z.boolean().default(false),
  earlyStopDuplicates: z.coerce.number().int().min(0).max(500).optional(),
});

const redditRunSchema = z.object({
  source: z.literal('reddit'),
  subreddits: z.union([z.string(), z.array(z.string())]).optional(),
  keywords: z.union([z.string(), z.array(z.string())]).optional(),
  query: z.string().trim().optional(),
  target: z.string().trim().optional(),
  sort: z.enum(['relevance', 'hot', 'top', 'new', 'comments']).default('new'),
  timeFilter: z.enum(['hour', 'day', 'week', 'month', 'year', 'all']).default('year'),
  maxItems: z.coerce.number().int().min(1).max(500).default(50),
  headless: z.boolean().optional(),
  skipExisting: z.boolean().default(true),
  earlyStopOnDuplicates: z.boolean().default(false),
  earlyStopDuplicates: z.coerce.number().int().min(0).max(500).optional(),
});

const socialRunCommonFields = {
  keyword: z.string().trim().optional(),
  query: z.string().trim().optional(),
  target: z.string().trim().optional(),
  maxItems: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_SOCIAL_MAX_ITEMS)
    .transform((v) => Math.min(SOCIAL_MAX_ITEMS_CAP, v)),
  headless: z.boolean().optional(),
  skipExisting: z.boolean().default(true),
  earlyStopOnDuplicates: z.boolean().default(false),
  earlyStopDuplicates: z.coerce.number().int().min(0).max(500).optional(),
};

const threadsRunSchema = z.object({
  source: z.literal('threads'),
  ...socialRunCommonFields,
  sort: z.enum(['recent', 'top']).default('recent'),
});

const xRunSchema = z.object({
  source: z.literal('x'),
  ...socialRunCommonFields,
  sort: z.enum(['latest', 'top']).default('latest'),
  timeFilter: z.enum(['all', 'day', 'week', 'month', 'year']).default('all'),
});

const runJobSchema = z
  .discriminatedUnion('source', [
    playStoreRunSchema,
    redditRunSchema,
    threadsRunSchema,
    xRunSchema,
  ])
  .superRefine((data, ctx) => {
    if (data.source === 'playstore') {
      const resolvedTarget = (data.target || data.appId || data.keyword || data.query || '').trim();
      if (!resolvedTarget) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['target'],
          message: 'Play Store requires target, appId, keyword, or query',
        });
      }
      if (!data.ratings && data.minRating > data.maxRating) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['minRating'],
          message: 'minRating cannot be greater than maxRating',
        });
      }
      return;
    }

    if (data.source === 'threads' || data.source === 'x') {
      const resolvedKeyword = (data.keyword || data.query || data.target || '').trim();
      if (!resolvedKeyword) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['keyword'],
          message: `${data.source === 'threads' ? 'Threads' : 'X'} requires a search keyword`,
        });
      }
      return;
    }

    const subs = parseSubreddits(data.subreddits);
    const queryStr = buildRedditSearchQuery(data.keywords, data.query || data.target);
    if (subs.length === 0 && !queryStr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['keywords'],
        message: 'Reddit requires at least one valid subreddit or search keyword/query',
      });
    }
  });

function initSseResponse(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

function writeSseData(res: Response, payload: Record<string, unknown>, id?: number): void {
  if (res.writableEnded) return;
  if (id !== undefined) {
    res.write(`id: ${id}\n`);
  }
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const ideasQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  status: z.string().trim().min(1).optional(),
});

const ideaIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const updateIdeaStatusSchema = z.object({
  status: z.string().trim().min(1, 'Status wajib diisi').max(50),
});

const postsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  source: z.string().trim().min(1).optional(),
  is_analyzed: z
    .enum(['true', 'false', '1', '0'])
    .transform((v) => v === 'true' || v === '1')
    .optional(),
  search: z.string().trim().max(200).optional(),
});

const postIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const updatePostAnalyzedSchema = z.object({
  is_analyzed: z.boolean(),
});

function parseSourcePostIds(rawJson: string): number[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<number>();
    const ids: number[] = [];
    for (const item of parsed) {
      const num = Number(item);
      if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
        seen.add(num);
        ids.push(num);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function chunkIds(ids: number[], size = 200): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

interface EnrichedAppIdea extends AppIdea {
  source_post_ids: number[];
  categories: string[];
}

function enrichIdeasWithCategories(ideas: AppIdea[]): EnrichedAppIdea[] {
  if (ideas.length === 0) return [];

  const parsedIdsMap = new Map<number, number[]>();
  const allPostIds = new Set<number>();

  for (const idea of ideas) {
    const ids = parseSourcePostIds(idea.source_post_ids_json);
    parsedIdsMap.set(idea.id, ids);
    for (const id of ids) {
      allPostIds.add(id);
    }
  }

  const painPointsByPostId = new Map<number, PainPoint[]>();
  for (const chunk of chunkIds(Array.from(allPostIds), 200)) {
    const rows = db
      .select()
      .from(painPoints)
      .where(inArray(painPoints.raw_post_id, chunk))
      .all();

    for (const row of rows) {
      let list = painPointsByPostId.get(row.raw_post_id);
      if (!list) {
        list = [];
        painPointsByPostId.set(row.raw_post_id, list);
      }
      list.push(row);
    }
  }

  return ideas.map((idea) => {
    const sourcePostIds = parsedIdsMap.get(idea.id) ?? [];
    const categorySet = new Set<string>();
    for (const postId of sourcePostIds) {
      const matched = painPointsByPostId.get(postId) ?? [];
      for (const pp of matched) {
        const normalized = pp.category.trim().toLowerCase();
        if (normalized) {
          categorySet.add(normalized);
        }
      }
    }

    return {
      ...idea,
      source_post_ids: sourcePostIds,
      categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
    };
  });
}

function getDistinctPainPointCategories(): string[] {
  const rows = sqlite
    .prepare(
      `SELECT DISTINCT LOWER(TRIM(category)) AS category
       FROM pain_points
       WHERE TRIM(category) != ''
       ORDER BY category ASC`
    )
    .all() as Array<{ category: string }>;
  return rows.map((row) => row.category).filter(Boolean);
}

apiRouter.get('/health', (_req, res, next) => {
  try {
    const ping = sqlite.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    const [jobsCount] = db.select({ value: count() }).from(scrapeJobs).all();
    const [postsCount] = db.select({ value: count() }).from(rawPosts).all();
    const [painPointsCount] = db.select({ value: count() }).from(painPoints).all();
    const [ideasCount] = db.select({ value: count() }).from(appIdeas).all();

    res.status(200).json({
      status: 'ok',
      service: 'athena-scraper',
      env: env.NODE_ENV,
      timestamp: new Date().toISOString(),
      database: {
        connected: ping?.ok === 1,
      },
      counts: {
        jobs: jobsCount?.value ?? 0,
        posts: postsCount?.value ?? 0,
        pain_points: painPointsCount?.value ?? 0,
        ideas: ideasCount?.value ?? 0,
      },
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/social/status', (_req, res, next) => {
  try {
    const profiles = getAllSocialProfilesStatus();
    res.status(200).json({
      maxItemsCap: SOCIAL_MAX_ITEMS_CAP,
      profiles,
      threads: profiles.threads,
      x: profiles.x,
      reddit: profiles.reddit,
      browserLock: getBrowserLockState(),
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/scheduler', (_req, res, next) => {
  try {
    res.status(200).json(getSchedulerState());
  } catch (err) {
    next(err);
  }
});

apiRouter.put('/scheduler', (req, res, next) => {
  try {
    const updatedState = updateSchedulerConfig(req.body);
    res.status(200).json(updatedState);
  } catch (err) {
    if (err instanceof SchedulerValidationError) {
      res.status(400).json({
        error: err.message,
        details: err.flattened,
      });
      return;
    }
    next(err);
  }
});

apiRouter.post('/jobs/run', (req, res, next) => {
  try {
    const parsed = runJobSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid job parameters',
        details: parsed.error.flatten(),
      });
      return;
    }

    const data = parsed.data;
    let jobInput: RunJobInput;

    if (data.source === 'playstore') {
      const target = (data.target || data.appId || data.keyword || data.query || '').trim();
      const mode =
        data.mode ??
        (data.appId && !data.target && !data.keyword ? 'appId' : data.keyword && !data.target && !data.appId ? 'search' : 'auto');

      jobInput = {
        source: 'playstore',
        target,
        mode,
        sort: data.sort,
        lang: data.lang,
        country: data.country,
        minRating: data.minRating,
        maxRating: data.maxRating,
        ratings: data.ratings,
        maxItems: data.maxItems,
        maxApps: data.maxApps,
        skipExisting: data.skipExisting,
        earlyStopOnDuplicates: data.earlyStopOnDuplicates,
        ...(data.earlyStopDuplicates !== undefined
          ? { earlyStopDuplicates: data.earlyStopDuplicates }
          : {}),
      };
    } else if (data.source === 'threads') {
      const keyword = (data.keyword || data.query || data.target || '').trim();
      jobInput = {
        source: 'threads',
        keyword,
        sort: data.sort,
        maxItems: data.maxItems,
        headless: data.headless,
        skipExisting: data.skipExisting,
        earlyStopOnDuplicates: data.earlyStopOnDuplicates,
        ...(data.earlyStopDuplicates !== undefined
          ? { earlyStopDuplicates: data.earlyStopDuplicates }
          : {}),
      };
    } else if (data.source === 'x') {
      const keyword = (data.keyword || data.query || data.target || '').trim();
      jobInput = {
        source: 'x',
        keyword,
        sort: data.sort,
        timeFilter: data.timeFilter,
        maxItems: data.maxItems,
        headless: data.headless,
        skipExisting: data.skipExisting,
        earlyStopOnDuplicates: data.earlyStopOnDuplicates,
        ...(data.earlyStopDuplicates !== undefined
          ? { earlyStopDuplicates: data.earlyStopDuplicates }
          : {}),
      };
    } else {
      jobInput = {
        source: 'reddit',
        subreddits: data.subreddits,
        keywords: data.keywords,
        query: data.query || data.target,
        sort: data.sort,
        timeFilter: data.timeFilter,
        maxItems: data.maxItems,
        headless: data.headless,
        skipExisting: data.skipExisting,
        earlyStopOnDuplicates: data.earlyStopOnDuplicates,
        ...(data.earlyStopDuplicates !== undefined
          ? { earlyStopDuplicates: data.earlyStopDuplicates }
          : {}),
      };
    }

    const job = startScrapeJob(jobInput);
    res.status(202).json({
      jobId: job.id,
      status: job.status,
      data: job,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/jobs/:id/logs', (req, res, next) => {
  try {
    const parsed = jobIdParamSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid job ID', details: parsed.error.flatten() });
      return;
    }

    const { id } = parsed.data;
    const job = db.select().from(scrapeJobs).where(eq(scrapeJobs.id, id)).get();
    if (!job) {
      res.status(404).json({ error: 'Scrape job not found' });
      return;
    }

    initSseResponse(res);
    res.write(`: connected job=${id}\n\n`);

    const sentLogIds = new Set<number>();
    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      jobEvents.off(`job:${id}:log`, onLog);
      jobEvents.off(`job:${id}:status`, onStatus);
    };

    const onLog = (entry: JobLogEntry) => {
      if (closed || sentLogIds.has(entry.id)) return;
      sentLogIds.add(entry.id);
      writeSseData(res, { type: 'log', ...entry }, entry.id);
    };

    const onStatus = (payload: JobStatusPayload) => {
      if (closed) return;
      writeSseData(res, { type: 'status', ...payload });
      if (payload.status === 'completed' || payload.status === 'failed') {
        cleanup();
        res.end();
      }
    };

    jobEvents.on(`job:${id}:log`, onLog);
    jobEvents.on(`job:${id}:status`, onStatus);

    req.on('close', cleanup);

    for (const entry of getJobLogs(id)) {
      if (!sentLogIds.has(entry.id)) {
        sentLogIds.add(entry.id);
        writeSseData(res, { type: 'log', ...entry }, entry.id);
      }
    }

    const latestJob = db.select().from(scrapeJobs).where(eq(scrapeJobs.id, id)).get();
    if (latestJob && (latestJob.status === 'completed' || latestJob.status === 'failed')) {
      const cachedTerminal = getJobTerminalStatus(id);
      writeSseData(res, {
        type: 'status',
        jobId: latestJob.id,
        source: latestJob.source,
        status: latestJob.status,
        items_found: cachedTerminal?.items_found ?? latestJob.items_found,
        ...(cachedTerminal?.inserted_count !== undefined
          ? { inserted_count: cachedTerminal.inserted_count }
          : {}),
        ...(cachedTerminal?.duplicate_count !== undefined
          ? { duplicate_count: cachedTerminal.duplicate_count }
          : {}),
        ...(cachedTerminal?.stopped_early !== undefined
          ? { stopped_early: cachedTerminal.stopped_early }
          : {}),
        ...(cachedTerminal?.error !== undefined ? { error: cachedTerminal.error } : {}),
        finished_at: cachedTerminal?.finished_at ?? latestJob.finished_at,
      });
      cleanup();
      res.end();
      return;
    }

    heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 15000);
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/jobs/:id', (req, res, next) => {
  try {
    const parsed = jobIdParamSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid job ID', details: parsed.error.flatten() });
      return;
    }

    const job = db.select().from(scrapeJobs).where(eq(scrapeJobs.id, parsed.data.id)).get();
    if (!job) {
      res.status(404).json({ error: 'Scrape job not found' });
      return;
    }

    res.status(200).json({ data: job });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/logs/stream', (req, res, next) => {
  try {
    const parsed = globalLogsStreamQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
      return;
    }

    const { replay } = parsed.data;
    initSseResponse(res);
    res.write(': connected global\n\n');

    const sentLogIds = new Set<number>();
    let closed = false;

    const onLog = (entry: JobLogEntry) => {
      if (closed || sentLogIds.has(entry.id)) return;
      sentLogIds.add(entry.id);
      writeSseData(res, { type: 'log', ...entry }, entry.id);
    };

    const onStatus = (payload: JobStatusPayload) => {
      if (closed) return;
      writeSseData(res, { type: 'status', ...payload });
    };

    jobEvents.on('global:log', onLog);
    jobEvents.on('global:status', onStatus);

    for (const entry of getGlobalLogs(replay)) {
      if (!sentLogIds.has(entry.id)) {
        sentLogIds.add(entry.id);
        writeSseData(res, { type: 'log', ...entry }, entry.id);
      }
    }

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 15000);

    req.on('close', () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      jobEvents.off('global:log', onLog);
      jobEvents.off('global:status', onStatus);
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/jobs', (req, res, next) => {
  try {
    const parsed = jobsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
      return;
    }

    const { limit, source, status } = parsed.data;
    const conditions: SQL[] = [];
    if (source) conditions.push(eq(scrapeJobs.source, source));
    if (status) conditions.push(eq(scrapeJobs.status, status));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const data = db
      .select()
      .from(scrapeJobs)
      .where(whereClause)
      .orderBy(desc(scrapeJobs.id))
      .limit(limit)
      .all();

    const [totalRow] = db.select({ value: count() }).from(scrapeJobs).where(whereClause).all();

    res.status(200).json({
      data,
      total: totalRow?.value ?? 0,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/ideas', (req, res, next) => {
  try {
    const parsed = ideasQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
      return;
    }

    const { limit, status } = parsed.data;
    const whereClause = status ? eq(appIdeas.status, status) : undefined;

    const rows = db
      .select()
      .from(appIdeas)
      .where(whereClause)
      .orderBy(desc(appIdeas.avg_urgency), desc(appIdeas.id))
      .limit(limit)
      .all();

    const data = enrichIdeasWithCategories(rows);
    const categories = getDistinctPainPointCategories();

    const [totalRow] = db.select({ value: count() }).from(appIdeas).where(whereClause).all();

    res.status(200).json({
      data,
      total: totalRow?.value ?? 0,
      categories,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/ideas/:id', (req, res, next) => {
  try {
    const parsedParams = ideaIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      res.status(400).json({ error: 'Invalid idea ID', details: parsedParams.error.flatten() });
      return;
    }

    const { id } = parsedParams.data;
    const idea = db.select().from(appIdeas).where(eq(appIdeas.id, id)).get();
    if (!idea) {
      res.status(404).json({ error: 'App idea not found' });
      return;
    }

    const sourcePostIds = parseSourcePostIds(idea.source_post_ids_json);

    const postsById = new Map<number, RawPost>();
    const painPointsByPostId = new Map<number, PainPoint[]>();
    const matchedPainPoints: PainPoint[] = [];

    for (const chunk of chunkIds(sourcePostIds, 200)) {
      const postRows = db
        .select()
        .from(rawPosts)
        .where(inArray(rawPosts.id, chunk))
        .all();
      for (const row of postRows) {
        postsById.set(row.id, row);
      }

      const ppRows = db
        .select()
        .from(painPoints)
        .where(inArray(painPoints.raw_post_id, chunk))
        .all();
      for (const pp of ppRows) {
        matchedPainPoints.push(pp);
        let list = painPointsByPostId.get(pp.raw_post_id);
        if (!list) {
          list = [];
          painPointsByPostId.set(pp.raw_post_id, list);
        }
        list.push(pp);
      }
    }

    const categorySet = new Set<string>();
    for (const pp of matchedPainPoints) {
      const normalized = pp.category.trim().toLowerCase();
      if (normalized) {
        categorySet.add(normalized);
      }
    }

    const sourcePosts = sourcePostIds
      .map((postId) => postsById.get(postId))
      .filter((row): row is RawPost => Boolean(row))
      .map((post) => ({
        ...post,
        pain_points: painPointsByPostId.get(post.id) ?? [],
      }));

    res.status(200).json({
      data: {
        ...idea,
        source_post_ids: sourcePostIds,
        categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
        pain_points: matchedPainPoints,
        source_posts: sourcePosts,
      },
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.patch('/ideas/:id', (req, res, next) => {
  try {
    const parsedParams = ideaIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      res.status(400).json({ error: 'Invalid idea ID', details: parsedParams.error.flatten() });
      return;
    }

    const parsedBody = updateIdeaStatusSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsedBody.error.flatten() });
      return;
    }

    const { id } = parsedParams.data;
    const { status } = parsedBody.data;

    const updated = db
      .update(appIdeas)
      .set({ status })
      .where(eq(appIdeas.id, id))
      .returning()
      .get();

    if (!updated) {
      res.status(404).json({ error: 'App idea not found' });
      return;
    }

    const [enriched] = enrichIdeasWithCategories([updated]);
    res.status(200).json({ data: enriched ?? updated });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/posts', (req, res, next) => {
  try {
    const parsed = postsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
      return;
    }

    const { limit, offset, source, is_analyzed, search } = parsed.data;
    const conditions: SQL[] = [];
    if (source) conditions.push(eq(rawPosts.source, source));
    if (is_analyzed !== undefined) conditions.push(eq(rawPosts.is_analyzed, is_analyzed));
    if (search) {
      const escaped = search.replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      const likeCondition = sql`(${rawPosts.content} LIKE ${pattern} ESCAPE '\\' OR ${rawPosts.external_id} LIKE ${pattern} ESCAPE '\\' OR ${rawPosts.url} LIKE ${pattern} ESCAPE '\\')`;
      const idMatch = search.match(/^#?(\d+)$/);
      const parsedId = idMatch ? Number(idMatch[1]) : null;
      if (parsedId !== null && Number.isSafeInteger(parsedId) && parsedId > 0) {
        const combined = or(eq(rawPosts.id, parsedId), likeCondition);
        if (combined) {
          conditions.push(combined);
        }
      } else {
        conditions.push(likeCondition);
      }
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const data = db
      .select()
      .from(rawPosts)
      .where(whereClause)
      .orderBy(desc(rawPosts.id))
      .limit(limit)
      .offset(offset)
      .all();

    const [totalRow] = db.select({ value: count() }).from(rawPosts).where(whereClause).all();

    res.status(200).json({
      data,
      total: totalRow?.value ?? 0,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.patch('/posts/:id', (req, res, next) => {
  try {
    const parsedParams = postIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      res.status(400).json({ error: 'Invalid post ID', details: parsedParams.error.flatten() });
      return;
    }

    const parsedBody = updatePostAnalyzedSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsedBody.error.flatten() });
      return;
    }

    const { id } = parsedParams.data;
    const { is_analyzed } = parsedBody.data;

    const updated = db
      .update(rawPosts)
      .set({ is_analyzed })
      .where(eq(rawPosts.id, id))
      .returning()
      .get();

    if (!updated) {
      res.status(404).json({ error: 'Raw post not found' });
      return;
    }

    res.status(200).json({ data: updated });
  } catch (err) {
    next(err);
  }
});

apiRouter.delete('/posts/:id', (req, res, next) => {
  try {
    const parsedParams = postIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      res.status(400).json({ error: 'Invalid post ID', details: parsedParams.error.flatten() });
      return;
    }

    const { id } = parsedParams.data;

    const deleted = sqlite.transaction(() => {
      const existing = db.select().from(rawPosts).where(eq(rawPosts.id, id)).get();
      if (!existing) {
        return false;
      }

      db.delete(rawPosts).where(eq(rawPosts.id, id)).run();

      const allIdeas = db.select().from(appIdeas).all();
      for (const idea of allIdeas) {
        const currentIds = parseSourcePostIds(idea.source_post_ids_json);
        if (!currentIds.includes(id)) continue;

        const nextIds = currentIds.filter((postId) => postId !== id);
        db.update(appIdeas)
          .set({
            source_post_ids_json: JSON.stringify(nextIds),
            evidence_count: nextIds.length,
          })
          .where(eq(appIdeas.id, idea.id))
          .run();
      }

      return true;
    })();

    if (!deleted) {
      res.status(404).json({ error: 'Raw post not found' });
      return;
    }

    res.status(200).json({ deleted: true, id });
  } catch (err) {
    next(err);
  }
});
