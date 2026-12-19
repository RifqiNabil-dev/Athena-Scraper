import { Router } from 'express';
import { and, count, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../config/env.js';
import { appIdeas, db, painPoints, rawPosts, scrapeJobs, sqlite } from '../db/index.js';

export const apiRouter = Router();

const jobsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  source: z.string().trim().min(1).optional(),
  status: z.string().trim().min(1).optional(),
});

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
