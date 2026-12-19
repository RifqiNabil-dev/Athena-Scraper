import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { appIdeas, db, painPoints, rawPosts, sqlite } from '../db/index.js';

export type AnalysisImportErrorCode =
  | 'EMPTY_INPUT'
  | 'JSON_PARSE_ERROR'
  | 'ZOD_VALIDATION_ERROR'
  | 'NO_MATCHING_POSTS';

export interface AnalysisImportIssue {
  path: string;
  message: string;
}

export class AnalysisImportError extends Error {
  public readonly code: AnalysisImportErrorCode;
  public readonly issues: AnalysisImportIssue[];

  constructor(
    code: AnalysisImportErrorCode,
    message: string,
    issues: AnalysisImportIssue[] = []
  ) {
    super(message);
    this.name = 'AnalysisImportError';
    this.code = code;
    this.issues = issues;
  }
}

const willingnessToPaySignalSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((val) => {
    if (val === 'none' || val === 'low' || val === 'medium' || val === 'high') {
      return val;
    }
    if (val === 'rendah') return 'low';
    if (val === 'sedang' || val === 'menengah') return 'medium';
    if (val === 'tinggi' || val === 'kuat') return 'high';
    if (val === 'tidak ada' || val === 'kosong' || val === '') return 'none';
    return val;
  })
  .pipe(
    z.enum(['none', 'low', 'medium', 'high'], {
      errorMap: () => ({
        message:
          "willingness_to_pay_signal harus salah satu dari: 'none', 'low', 'medium', 'high'",
      }),
    })
  );

export const painPointItemSchema = z.object({
  raw_post_id: z.coerce.number().int('raw_post_id harus bilangan bulat').positive({
    message: 'raw_post_id harus bilangan bulat positif',
  }),
  problem_summary: z.string().trim().min(3, 'problem_summary minimal 3 karakter'),
  category: z.string().trim().min(1, 'category wajib diisi'),
  urgency_score: z.coerce
    .number()
    .int('urgency_score harus bilangan bulat')
    .min(1, 'urgency_score minimal 1')
    .max(5, 'urgency_score maksimal 5'),
  willingness_to_pay_signal: willingnessToPaySignalSchema,
});

export const appIdeaItemSchema = z.object({
  title: z.string().trim().min(3, 'title ide aplikasi minimal 3 karakter'),
  target_user: z.string().trim().min(2, 'target_user minimal 2 karakter'),
  problem_statement: z.string().trim().min(5, 'problem_statement minimal 5 karakter'),
  proposed_solution: z.string().trim().min(5, 'proposed_solution minimal 5 karakter'),
  source_post_ids: z
    .array(
      z.coerce
        .number()
        .int('source_post_ids harus berisi bilangan bulat')
        .positive('source_post_ids harus berisi ID post positif')
    )
    .min(1, 'source_post_ids minimal berisi 1 ID raw_post pendukung'),
});

export const analysisPayloadSchema = z.object({
  processed_post_ids: z
    .array(
      z.coerce
        .number()
        .int('processed_post_ids harus berisi bilangan bulat')
        .positive('processed_post_ids harus berisi ID post positif')
    )
    .min(1, 'processed_post_ids minimal berisi 1 ID post yang dianalisis'),
  pain_points: z.array(painPointItemSchema),
  app_ideas: z.array(appIdeaItemSchema),
});

export type AnalysisPayload = z.infer<typeof analysisPayloadSchema>;

export interface ImportAnalysisSummary {
  processedPostsRequested: number;
  postsMarkedAnalyzed: number;
  painPointsInserted: number;
  appIdeasCreated: number;
  appIdeasUpdated: number;
  skippedUnknownPostIds: number;
}

function isTargetAnalysisObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return 'processed_post_ids' in obj || 'pain_points' in obj || 'app_ideas' in obj;
}

function findBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let startIndex = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) {
        startIndex = i;
      }
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && startIndex !== -1) {
          candidates.push(text.slice(startIndex, i + 1));
          startIndex = -1;
        }
      }
    }
  }

  return candidates;
}

function tryParseJsonCandidate(snippet: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(snippet) };
  } catch {
    return { ok: false };
  }
}

export function extractJsonFromText(rawText: string): unknown {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new AnalysisImportError(
      'EMPTY_INPUT',
      'Teks respons kosong; tidak ditemukan blok JSON hasil analisis.'
    );
  }

  // Strategy 1: Markdown code fences (```json ... ``` or ``` ... ```)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const parsedFromFences: unknown[] = [];
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(cleaned)) !== null) {
    const block = match[1].trim();
    if (!block) continue;

    const direct = tryParseJsonCandidate(block);
    if (direct.ok) {
      if (isTargetAnalysisObject(direct.value)) {
        return direct.value;
      }
      parsedFromFences.push(direct.value);
      continue;
    }

    for (const candidate of findBalancedJsonObjects(block)) {
      const parsed = tryParseJsonCandidate(candidate);
      if (parsed.ok) {
        if (isTargetAnalysisObject(parsed.value)) {
          return parsed.value;
        }
        parsedFromFences.push(parsed.value);
      }
    }
  }

  if (parsedFromFences.length > 0) {
    return parsedFromFences[0];
  }

  // Strategy 2: String-aware balanced `{ ... }` scanner on raw text
  const balancedCandidates = findBalancedJsonObjects(cleaned);
  let fallbackParsed: unknown = undefined;
  let hasFallback = false;

  for (const candidate of balancedCandidates) {
    const parsed = tryParseJsonCandidate(candidate);
    if (parsed.ok) {
      if (isTargetAnalysisObject(parsed.value)) {
        return parsed.value;
      }
      if (!hasFallback) {
        fallbackParsed = parsed.value;
        hasFallback = true;
      }
    }
  }

  if (hasFallback) {
    return fallbackParsed;
  }

  // Strategy 3: Attempt direct JSON.parse on outermost { ... } to surface a detailed syntax error
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const targetSnippet =
    firstBrace !== -1 && lastBrace > firstBrace
      ? cleaned.slice(firstBrace, lastBrace + 1)
      : cleaned;

  try {
    return JSON.parse(targetSnippet);
  } catch (err) {
    const parseMessage = err instanceof Error ? err.message : String(err);
    throw new AnalysisImportError(
      'JSON_PARSE_ERROR',
      `Gagal mengekstrak/mem-parsing JSON dari respons: ${parseMessage}`,
      [{ path: '(json)', message: parseMessage }]
    );
  }
}

export function validateAnalysisPayload(rawText: string): AnalysisPayload {
  const extracted = extractJsonFromText(rawText);
  const parsed = analysisPayloadSchema.safeParse(extracted);

  if (!parsed.success) {
    const issues: AnalysisImportIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
      message: issue.message,
    }));

    const detailText = issues
      .slice(0, 8)
      .map((item) => `${item.path}: ${item.message}`)
      .join('; ');
    const suffix = issues.length > 8 ? ` (+${issues.length - 8} masalah lainnya)` : '';

    throw new AnalysisImportError(
      'ZOD_VALIDATION_ERROR',
      `Validasi JSON hasil analisis gagal (${issues.length} masalah): ${detailText}${suffix}`,
      issues
    );
  }

  return parsed.data;
}

function normalizeIdeaTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseSourcePostIdsJson(rawJson: string): number[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const ids: number[] = [];
    for (const item of parsed) {
      const num = Number(item);
      if (Number.isInteger(num) && num > 0) {
        ids.push(num);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function computeAverageUrgencyForPostIds(postIds: number[]): number | null {
  if (postIds.length === 0) return null;

  let totalScore = 0;
  let totalCount = 0;

  for (const chunk of chunkArray(postIds, 200)) {
    const rows = db
      .select({ urgency_score: painPoints.urgency_score })
      .from(painPoints)
      .where(inArray(painPoints.raw_post_id, chunk))
      .all();

    for (const row of rows) {
      totalScore += row.urgency_score;
      totalCount += 1;
    }
  }

  if (totalCount === 0) return null;
  return Number((totalScore / totalCount).toFixed(2));
}

export function importAnalysisResult(rawText: string): ImportAnalysisSummary {
  const payload = validateAnalysisPayload(rawText);

  const runImportTx = sqlite.transaction((data: AnalysisPayload): ImportAnalysisSummary => {
    // 1. Collect all referenced raw_post IDs and verify which ones exist in SQLite
    const allReferencedIds = new Set<number>();
    for (const id of data.processed_post_ids) allReferencedIds.add(id);
    for (const pp of data.pain_points) allReferencedIds.add(pp.raw_post_id);
    for (const idea of data.app_ideas) {
      for (const id of idea.source_post_ids) allReferencedIds.add(id);
    }

    const existingPostIds = new Set<number>();
    for (const chunk of chunkArray(Array.from(allReferencedIds), 200)) {
      const found = db
        .select({ id: rawPosts.id })
        .from(rawPosts)
        .where(inArray(rawPosts.id, chunk))
        .all();
      for (const row of found) {
        existingPostIds.add(row.id);
      }
    }

    if (existingPostIds.size === 0) {
      throw new AnalysisImportError(
        'NO_MATCHING_POSTS',
        'Tidak ada ID raw_posts pada JSON yang ditemukan di database.',
        [
          {
            path: 'processed_post_ids',
            message: 'Seluruh ID raw_posts yang direferensikan tidak ditemukan di tabel raw_posts',
          },
        ]
      );
    }

    const skippedUnknownPostIds = allReferencedIds.size - existingPostIds.size;

    // 2. Insert pain_points (avoiding exact duplicate (raw_post_id, problem_summary) on manual re-import)
    const validPainPointPostIds = Array.from(
      new Set(
        data.pain_points
          .map((pp) => pp.raw_post_id)
          .filter((id) => existingPostIds.has(id))
      )
    );

    const existingPainPointKeys = new Set<string>();
    for (const chunk of chunkArray(validPainPointPostIds, 200)) {
      const existingRows = db
        .select({
          raw_post_id: painPoints.raw_post_id,
          problem_summary: painPoints.problem_summary,
        })
        .from(painPoints)
        .where(inArray(painPoints.raw_post_id, chunk))
        .all();

      for (const row of existingRows) {
        existingPainPointKeys.add(
          `${row.raw_post_id}::${row.problem_summary.trim().toLowerCase()}`
        );
      }
    }

    let painPointsInserted = 0;
    for (const pp of data.pain_points) {
      if (!existingPostIds.has(pp.raw_post_id)) continue;
      const dedupeKey = `${pp.raw_post_id}::${pp.problem_summary.trim().toLowerCase()}`;
      if (existingPainPointKeys.has(dedupeKey)) continue;
      existingPainPointKeys.add(dedupeKey);

      db.insert(painPoints)
        .values({
          raw_post_id: pp.raw_post_id,
          problem_summary: pp.problem_summary,
          category: pp.category,
          urgency_score: pp.urgency_score,
          willingness_to_pay_signal: pp.willingness_to_pay_signal,
        })
        .run();

      painPointsInserted += 1;
    }

    // 3. Upsert / merge app_ideas by normalized title & compute accurate evidence_count + avg_urgency
    const existingIdeas = db.select().from(appIdeas).all();
    const ideasByNormalizedTitle = new Map<
      string,
      {
        id: number;
        title: string;
        target_user: string;
        problem_statement: string;
        proposed_solution: string;
        evidence_count: number;
        avg_urgency: number;
        source_post_ids_json: string;
        status: string;
      }
    >();

    for (const row of existingIdeas) {
      ideasByNormalizedTitle.set(normalizeIdeaTitle(row.title), row);
    }

    let appIdeasCreated = 0;
    let appIdeasUpdated = 0;
    const updatedExistingIds = new Set<number>();

    for (const idea of data.app_ideas) {
      const validSourceIds = idea.source_post_ids.filter((id) => existingPostIds.has(id));
      if (validSourceIds.length === 0) continue;

      const normTitle = normalizeIdeaTitle(idea.title);
      const existing = ideasByNormalizedTitle.get(normTitle);

      if (existing) {
        const mergedSet = new Set<number>([
          ...parseSourcePostIdsJson(existing.source_post_ids_json),
          ...validSourceIds,
        ]);
        const mergedPostIds = Array.from(mergedSet).sort((a, b) => a - b);
        const computedAvg = computeAverageUrgencyForPostIds(mergedPostIds);
        const avgUrgency = computedAvg ?? existing.avg_urgency;
        const evidenceCount = mergedPostIds.length;
        const sourcePostIdsJson = JSON.stringify(mergedPostIds);

        db.update(appIdeas)
          .set({
            target_user: idea.target_user,
            problem_statement: idea.problem_statement,
            proposed_solution: idea.proposed_solution,
            evidence_count: evidenceCount,
            avg_urgency: avgUrgency,
            source_post_ids_json: sourcePostIdsJson,
          })
          .where(inArray(appIdeas.id, [existing.id]))
          .run();

        ideasByNormalizedTitle.set(normTitle, {
          ...existing,
          target_user: idea.target_user,
          problem_statement: idea.problem_statement,
          proposed_solution: idea.proposed_solution,
          evidence_count: evidenceCount,
          avg_urgency: avgUrgency,
          source_post_ids_json: sourcePostIdsJson,
        });

        if (!updatedExistingIds.has(existing.id)) {
          updatedExistingIds.add(existing.id);
          appIdeasUpdated += 1;
        }
      } else {
        const mergedPostIds = Array.from(new Set(validSourceIds)).sort((a, b) => a - b);
        const avgUrgency = computeAverageUrgencyForPostIds(mergedPostIds) ?? 0;
        const evidenceCount = mergedPostIds.length;
        const sourcePostIdsJson = JSON.stringify(mergedPostIds);

        const inserted = db
          .insert(appIdeas)
          .values({
            title: idea.title,
            target_user: idea.target_user,
            problem_statement: idea.problem_statement,
            proposed_solution: idea.proposed_solution,
            evidence_count: evidenceCount,
            avg_urgency: avgUrgency,
            source_post_ids_json: sourcePostIdsJson,
            status: 'new',
          })
          .returning()
          .get();

        ideasByNormalizedTitle.set(normTitle, inserted);
        appIdeasCreated += 1;
      }
    }

    // 4. Mark all valid referenced raw_posts as analyzed (is_analyzed = 1)
    const idsToMarkAnalyzed = Array.from(existingPostIds);
    let postsMarkedAnalyzed = 0;

    for (const chunk of chunkArray(idsToMarkAnalyzed, 200)) {
      const updateRes = db
        .update(rawPosts)
        .set({ is_analyzed: true })
        .where(inArray(rawPosts.id, chunk))
        .run();
      postsMarkedAnalyzed += updateRes.changes;
    }

    return {
      processedPostsRequested: data.processed_post_ids.length,
      postsMarkedAnalyzed,
      painPointsInserted,
      appIdeasCreated,
      appIdeasUpdated,
      skippedUnknownPostIds,
    };
  });

  return runImportTx(payload);
}
