import fs from 'node:fs';
import { Router } from 'express';
import { count, eq } from 'drizzle-orm';
import { z } from 'zod';
import { startGeminiAnalyzeJob } from '../ai/geminiWebAutomator.js';
import { AnalysisImportError, importAnalysisResult } from '../ai/importer.js';
import {
  buildAnalysisPrompt,
  DEFAULT_ANALYZE_LIMIT,
  MAX_ANALYZE_LIMIT,
  MIN_ANALYZE_LIMIT,
} from '../ai/promptBuilder.js';
import { env } from '../config/env.js';
import { resolveBrowserProfilePath } from '../config/paths.js';
import { appIdeas, db, painPoints, rawPosts } from '../db/index.js';
import { getBrowserLockState } from '../services/browserLock.js';
import { emitJobLog } from '../services/jobRunner.js';

export const analyzeRouter = Router();

const runAnalyzeBodySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(MIN_ANALYZE_LIMIT, `limit minimal ${MIN_ANALYZE_LIMIT}`)
    .max(MAX_ANALYZE_LIMIT, `limit maksimal ${MAX_ANALYZE_LIMIT}`)
    .default(DEFAULT_ANALYZE_LIMIT),
  headless: z.boolean().optional(),
});

const generatePromptBodySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(MIN_ANALYZE_LIMIT, `limit minimal ${MIN_ANALYZE_LIMIT}`)
    .max(MAX_ANALYZE_LIMIT, `limit maksimal ${MAX_ANALYZE_LIMIT}`)
    .default(DEFAULT_ANALYZE_LIMIT),
});

const importAnalyzeBodySchema = z
  .object({
    rawText: z.string().optional(),
    jsonText: z.string().optional(),
    text: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const content = (data.rawText ?? data.jsonText ?? data.text ?? '').trim();
    if (!content) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rawText'],
        message: 'Field rawText (teks JSON hasil analisis Gemini) wajib diisi.',
      });
    }
  });

analyzeRouter.get('/status', (_req, res, next) => {
  try {
    const [pendingRow] = db
      .select({ value: count() })
      .from(rawPosts)
      .where(eq(rawPosts.is_analyzed, false))
      .all();

    const [analyzedRow] = db
      .select({ value: count() })
      .from(rawPosts)
      .where(eq(rawPosts.is_analyzed, true))
      .all();

    const [painPointsRow] = db.select({ value: count() }).from(painPoints).all();
    const [appIdeasRow] = db.select({ value: count() }).from(appIdeas).all();

    const profilePath = resolveBrowserProfilePath('gemini');
    const profileExists = fs.existsSync(profilePath);
    let profileInitialized = false;
    if (profileExists) {
      try {
        profileInitialized = fs.readdirSync(profilePath).length > 0;
      } catch {
        profileInitialized = false;
      }
    }

    res.status(200).json({
      pendingPosts: pendingRow?.value ?? 0,
      analyzedPosts: analyzedRow?.value ?? 0,
      painPointsCount: painPointsRow?.value ?? 0,
      appIdeasCount: appIdeasRow?.value ?? 0,
      profileExists,
      geminiProfile: {
        exists: profileExists,
        initialized: profileInitialized,
        path: 'browser-profile/gemini',
      },
      browserLock: getBrowserLockState(),
    });
  } catch (err) {
    next(err);
  }
});

analyzeRouter.post('/run', (req, res, next) => {
  try {
    const parsed = runAnalyzeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid analyze run parameters',
        details: parsed.error.flatten(),
      });
      return;
    }

    const { limit, headless } = parsed.data;
    const resolvedHeadless = headless ?? env.PLAYWRIGHT_HEADLESS;
    const job = startGeminiAnalyzeJob({ limit, headless: resolvedHeadless });

    res.status(202).json({
      jobId: job.id,
      status: job.status,
      limit,
      headless: resolvedHeadless,
      data: job,
    });
  } catch (err) {
    next(err);
  }
});

analyzeRouter.post('/generate-prompt', (req, res, next) => {
  try {
    const parsed = generatePromptBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid generate-prompt parameters',
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = buildAnalysisPrompt({ limit: parsed.data.limit });
    if (result.postCount === 0) {
      res.status(400).json({
        error: 'Tidak ada raw_posts pending (is_analyzed = 0) untuk dianalisis.',
        postCount: 0,
      });
      return;
    }

    res.status(200).json({
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

analyzeRouter.post('/import', (req, res, next) => {
  try {
    const parsed = importAnalyzeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid import payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const rawText = (
      parsed.data.rawText ??
      parsed.data.jsonText ??
      parsed.data.text ??
      ''
    ).trim();

    const summary = importAnalysisResult(rawText);

    emitJobLog(
      null,
      'gemini-import',
      `Manual JSON import selesai: ${summary.postsMarkedAnalyzed} post dianalisis, ${summary.painPointsInserted} pain points, ${summary.appIdeasCreated} ide baru, ${summary.appIdeasUpdated} ide diperbarui.`,
      'success',
      summary as unknown as Record<string, unknown>
    );

    res.status(200).json({
      data: summary,
    });
  } catch (err) {
    if (err instanceof AnalysisImportError) {
      res.status(400).json({
        error: err.message,
        code: err.code,
        issues: err.issues,
      });
      return;
    }
    next(err);
  }
});
