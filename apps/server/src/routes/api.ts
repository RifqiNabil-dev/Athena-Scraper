import { Router, type Response } from 'express';
import { and, count, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../config/env.js';
import { appIdeas, db, painPoints, rawPosts, scrapeJobs, sqlite } from '../db/index.js';
import { buildRedditSearchQuery, parseSubreddits } from '../scrapers/reddit.js';
import {
  getGlobalLogs,
  getJobLogs,
  jobEvents,
  startScrapeJob,
  type JobLogEntry,
  type JobStatusPayload,
  type RunJobInput,
} from '../services/jobRunner.js';

export const apiRouter = Router();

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
  lang: z.string().trim().min(2).max(10).default('id'),
  country: z.string().trim().min(2).max(10).default('id'),
  minRating: z.coerce.number().int().min(1).max(5).default(1),
  maxRating: z.coerce.number().int().min(1).max(5).default(3),
  ratings: z.array(z.coerce.number().int().min(1).max(5)).min(1).max(5).optional(),
  maxItems: z.coerce.number().int().min(1).max(500).default(50),
  maxApps: z.coerce.number().int().min(1).max(10).default(3),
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
});

const runJobSchema = z
  .discriminatedUnion('source', [playStoreRunSchema, redditRunSchema])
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
});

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
        lang: data.lang,
        country: data.country,
        minRating: data.minRating,
        maxRating: data.maxRating,
        ratings: data.ratings,
        maxItems: data.maxItems,
        maxApps: data.maxApps,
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
      writeSseData(res, {
        type: 'status',
        jobId: latestJob.id,
        source: latestJob.source,
        status: latestJob.status,
        items_found: latestJob.items_found,
        finished_at: latestJob.finished_at,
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

    const data = db
      .select()
      .from(appIdeas)
      .where(whereClause)
      .orderBy(desc(appIdeas.avg_urgency), desc(appIdeas.id))
      .limit(limit)
      .all();

    const [totalRow] = db.select({ value: count() }).from(appIdeas).where(whereClause).all();

    res.status(200).json({
      data,
      total: totalRow?.value ?? 0,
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

    res.status(200).json({ data: updated });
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

    const { limit, offset, source, is_analyzed } = parsed.data;
    const conditions: SQL[] = [];
    if (source) conditions.push(eq(rawPosts.source, source));
    if (is_analyzed !== undefined) conditions.push(eq(rawPosts.is_analyzed, is_analyzed));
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
