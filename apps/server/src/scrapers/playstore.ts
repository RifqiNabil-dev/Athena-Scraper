import { withNetworkRetry } from '../utils/networkRetry.js';
import {
  DEFAULT_EARLY_STOP_DUPLICATES,
  type NormalizedRawPost,
  type ScrapeDedupeStats,
  type ScrapeLogger,
} from './types.js';

export type PlayStoreSort = 'newest' | 'helpfulness' | 'rating';

export interface PlayStoreScrapeOptions {
  target: string;
  mode?: 'auto' | 'appId' | 'search';
  sort?: PlayStoreSort;
  lang?: string;
  country?: string;
  minRating?: number;
  maxRating?: number;
  ratings?: number[];
  maxItems?: number;
  maxApps?: number;
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  gplayClient?: GplayApi;
  retryBaseDelayMs?: number;
  onLog?: ScrapeLogger;
}

interface GplayReviewItem {
  id?: string;
  date?: string;
  score?: number;
  url?: string;
  title?: string | null;
  text?: string | null;
}

interface GplayReviewsResult {
  data?: GplayReviewItem[];
  nextPaginationToken?: string | null;
}

interface GplayAppItem {
  appId?: string;
  title?: string;
}

export interface GplayApi {
  sort?: {
    NEWEST?: number;
    RATING?: number;
    HELPFULNESS?: number;
  };
  app: (opts: { appId: string; lang?: string; country?: string }) => Promise<GplayAppItem>;
  search: (opts: {
    term: string;
    num?: number;
    lang?: string;
    country?: string;
  }) => Promise<GplayAppItem[]>;
  reviews: (opts: {
    appId: string;
    lang?: string;
    country?: string;
    sort?: number;
    num?: number;
    paginate?: boolean;
    nextPaginationToken?: string;
  }) => Promise<GplayReviewsResult>;
}

const APP_ID_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const PAGE_DELAY_MS = 400;

let cachedGplay: GplayApi | null = null;

async function loadGplay(): Promise<GplayApi> {
  if (cachedGplay) return cachedGplay;

  const mod = (await import('google-play-scraper')) as unknown as Record<string, unknown>;
  const candidates: Array<Record<string, unknown> | undefined> = [
    mod,
    mod.default as Record<string, unknown> | undefined,
    (mod.default as Record<string, unknown> | undefined)?.default as
      | Record<string, unknown>
      | undefined,
  ];

  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate.reviews === 'function' &&
      typeof candidate.search === 'function'
    ) {
      cachedGplay = candidate as unknown as GplayApi;
      return cachedGplay;
    }
  }

  throw new Error('Failed to load google-play-scraper module');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractPlayStoreAppId(rawToken: string): string | null {
  const token = rawToken.trim();
  if (!token) return null;

  if (token.startsWith('http://') || token.startsWith('https://')) {
    try {
      const parsed = new URL(token);
      const idParam = parsed.searchParams.get('id')?.trim() ?? '';
      return APP_ID_REGEX.test(idParam) ? idParam : null;
    } catch {
      return null;
    }
  }

  return APP_ID_REGEX.test(token) ? token : null;
}

function normalizeDate(value?: string): string | null {
  if (!value) return null;
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

function buildReviewContent(
  appId: string,
  appTitle: string | undefined,
  title: string | null | undefined,
  text: string | null | undefined
): string {
  const cleanTitle = (title ?? '').trim();
  const cleanText = (text ?? '').trim();

  let body = '';
  if (cleanTitle && cleanText) {
    body = cleanText.toLowerCase().startsWith(cleanTitle.toLowerCase())
      ? cleanText
      : `${cleanTitle} — ${cleanText}`;
  } else {
    body = cleanText || cleanTitle;
  }

  if (!body) return '';

  const prefix = appTitle ? `[${appTitle} (${appId})]` : `[${appId}]`;
  return `${prefix} ${body}`.slice(0, 10000);
}

interface ResolvedApp {
  appId: string;
  title?: string;
}

async function resolveTargetApps(
  gplay: GplayApi,
  options: {
    target: string;
    mode: 'auto' | 'appId' | 'search';
    lang: string;
    country: string;
    maxApps: number;
    retryBaseDelayMs: number;
    log: ScrapeLogger;
  }
): Promise<ResolvedApp[]> {
  const { target, mode, lang, country, maxApps, retryBaseDelayMs, log } = options;
  const trimmedTarget = target.trim();
  if (!trimmedTarget) {
    throw new Error('Play Store target (App ID or keyword) is required');
  }

  const tokens = trimmedTarget
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  const extractedIds = tokens.map(extractPlayStoreAppId);
  const allTokensAreAppIds =
    extractedIds.length > 0 && extractedIds.every((id): id is string => id !== null);

  if (mode === 'appId' || (mode === 'auto' && allTokensAreAppIds)) {
    const appIds = extractedIds.filter((id): id is string => id !== null);
    if (appIds.length === 0) {
      throw new Error(`Invalid Play Store App ID: "${trimmedTarget}"`);
    }

    const resolved: ResolvedApp[] = [];
    for (const appId of appIds) {
      try {
        const info = await gplay.app({ appId, lang, country });
        resolved.push({ appId, title: info.title?.trim() || undefined });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isNotFound = /404|not found/i.test(msg);
        if (isNotFound && mode === 'auto' && appIds.length === 1) {
          log(
            `App ID "${appId}" not found directly; falling back to keyword search`,
            'warn'
          );
          return searchAppsByKeyword(gplay, trimmedTarget, maxApps, lang, country, retryBaseDelayMs, log);
        }
        if (isNotFound && mode === 'appId') {
          throw new Error(`Play Store app not found: ${appId}`);
        }
        log(`Could not fetch metadata for ${appId} (${msg}); continuing with reviews`, 'warn');
        resolved.push({ appId });
      }
    }

    log(
      `Resolved ${resolved.length} Play Store app(s): ${resolved
        .map((a) => (a.title ? `${a.title} (${a.appId})` : a.appId))
        .join(', ')}`,
      'info'
    );
    return resolved;
  }

  return searchAppsByKeyword(gplay, trimmedTarget, maxApps, lang, country, retryBaseDelayMs, log);
}

async function searchAppsByKeyword(
  gplay: GplayApi,
  term: string,
  maxApps: number,
  lang: string,
  country: string,
  retryBaseDelayMs: number,
  log: ScrapeLogger
): Promise<ResolvedApp[]> {
  log(`Searching Play Store apps for keyword "${term}" (lang=${lang}, country=${country})...`, 'info');
  const found = await withNetworkRetry(
    () => gplay.search({ term, num: maxApps, lang, country }),
    {
      label: `playstore-search:${term}`,
      maxRetries: 2,
      baseDelayMs: retryBaseDelayMs,
      onRetry: (attempt, maxRetries, delayMs, err) => {
        const msg = err instanceof Error ? err.message : String(err);
        log(
          `[playstore] Pencarian "${term}" mengalami gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${Math.round(
            delayMs / 1000
          )}s...`,
          'warn'
        );
      },
    }
  );

  const resolved: ResolvedApp[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    const appId = item.appId?.trim();
    if (!appId || seen.has(appId)) continue;
    seen.add(appId);
    resolved.push({ appId, title: item.title?.trim() || undefined });
    if (resolved.length >= maxApps) break;
  }

  if (resolved.length === 0) {
    log(`No Play Store apps found for keyword "${term}"`, 'warn');
    return [];
  }

  log(
    `Found ${resolved.length} app(s) for "${term}": ${resolved
      .map((a) => (a.title ? `${a.title} (${a.appId})` : a.appId))
      .join(', ')}`,
    'info'
  );
  return resolved;
}

export async function scrapePlayStore(
  options: PlayStoreScrapeOptions
): Promise<NormalizedRawPost[]> {
  const log: ScrapeLogger = options.onLog ?? (() => {});
  const mode = options.mode ?? 'auto';
  const lang = (options.lang ?? 'id').trim();
  const country = (options.country ?? 'id').trim();
  const minRating = options.minRating ?? 1;
  const maxRating = options.maxRating ?? 3;
  const maxItems = Math.max(1, Math.min(500, options.maxItems ?? 50));
  const maxApps = Math.max(1, Math.min(10, options.maxApps ?? 3));

  const allowedRatings = new Set<number>();
  if (options.ratings && options.ratings.length > 0) {
    for (const r of options.ratings) {
      if (r >= 1 && r <= 5) allowedRatings.add(Math.round(r));
    }
  } else {
    for (let r = minRating; r <= maxRating; r += 1) {
      if (r >= 1 && r <= 5) allowedRatings.add(r);
    }
  }

  if (allowedRatings.size === 0) {
    throw new Error('Play Store rating filter must include at least one star rating (1-5)');
  }

  const retryBaseDelayMs = options.retryBaseDelayMs ?? 2_000;
  const gplay = options.gplayClient ?? (await loadGplay());
  const apps = await resolveTargetApps(gplay, {
    target: options.target,
    mode,
    lang,
    country,
    maxApps,
    retryBaseDelayMs,
    log,
  });

  if (apps.length === 0) return [];

  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();
  const existingIds = options.existingIds;
  const dedupeStats = options.dedupeStats;
  const sortMode: PlayStoreSort =
    options.sort === 'helpfulness' || options.sort === 'rating' || options.sort === 'newest'
      ? options.sort
      : 'newest';
  const configuredEarlyStopDuplicates =
    options.earlyStopDuplicates !== undefined && Number.isFinite(options.earlyStopDuplicates)
      ? Math.max(0, Math.trunc(options.earlyStopDuplicates))
      : DEFAULT_EARLY_STOP_DUPLICATES;
  const isChronologicalSort = sortMode === 'newest';
  const earlyStopDuplicates = isChronologicalSort ? configuredEarlyStopDuplicates : 0;
  const resolvedGplaySort =
    sortMode === 'helpfulness'
      ? (gplay.sort?.HELPFULNESS ?? 1)
      : sortMode === 'rating'
        ? (gplay.sort?.RATING ?? 3)
        : (gplay.sort?.NEWEST ?? 2);
  const ratingsLabel = Array.from(allowedRatings).sort((a, b) => a - b).join(',');

  log(
    `Scraping Play Store reviews (sort=${sortMode}, stars=[${ratingsLabel}], lang=${lang}, country=${country}, maxItems=${maxItems})`,
    'info'
  );
  if (configuredEarlyStopDuplicates > 0 && !isChronologicalSort) {
    log(
      `[playstore] Catatan: earlyStopDuplicates=${configuredEarlyStopDuplicates} diabaikan karena sort=${sortMode} (non-kronologis); review lama tetap dilewati hingga kuota terpenuhi.`,
      'info'
    );
  }

  for (let appIdx = 0; appIdx < apps.length; appIdx += 1) {
    if (results.length >= maxItems) break;

    const app = apps[appIdx];
    const remainingTotal = maxItems - results.length;
    const remainingApps = apps.length - appIdx;
    const perAppQuota = Math.ceil(remainingTotal / remainingApps);
    const baseMaxPages = Math.min(10, Math.max(4, Math.ceil(perAppQuota / 10)));
    const maxPages =
      earlyStopDuplicates === 0 ? Math.min(10, Math.max(8, baseMaxPages)) : baseMaxPages;

    let appCollected = 0;
    let consecutiveExisting = 0;
    let appStoppedEarly = false;
    let nextPaginationToken: string | undefined;

    for (let page = 1; page <= maxPages; page += 1) {
      if (appCollected >= perAppQuota || results.length >= maxItems) break;
      if (page > 1) {
        await sleep(PAGE_DELAY_MS);
      }

      const response = await withNetworkRetry(
        () =>
          gplay.reviews({
            appId: app.appId,
            lang,
            country,
            sort: resolvedGplaySort,
            num: 150,
            paginate: true,
            nextPaginationToken,
          }),
        {
          label: `playstore-reviews:${app.appId}:p${page}`,
          maxRetries: 2,
          baseDelayMs: retryBaseDelayMs,
          onRetry: (attempt, maxRetries, delayMs, err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log(
              `[playstore] Fetch review ${app.appId} (hal ${page}) mengalami gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${Math.round(
                delayMs / 1000
              )}s...`,
              'warn'
            );
          },
        }
      );

      const batch = Array.isArray(response?.data) ? response.data : [];
      let pageMatched = 0;
      let pageSkippedExisting = 0;

      for (const item of batch) {
        if (appCollected >= perAppQuota || results.length >= maxItems) break;

        const score = typeof item.score === 'number' ? Math.round(item.score) : Number(item.score);
        if (!Number.isFinite(score) || !allowedRatings.has(score)) continue;

        const externalId = item.id ? String(item.id).trim() : '';
        if (!externalId || seenIds.has(externalId)) continue;

        const content = buildReviewContent(app.appId, app.title, item.title, item.text);
        if (!content) continue;

        seenIds.add(externalId);

        if (existingIds?.has(externalId)) {
          if (dedupeStats) {
            dedupeStats.skippedExisting += 1;
          }
          consecutiveExisting += 1;
          pageSkippedExisting += 1;
          if (earlyStopDuplicates > 0 && consecutiveExisting >= earlyStopDuplicates) {
            if (dedupeStats) {
              dedupeStats.stoppedEarly = true;
            }
            appStoppedEarly = true;
            break;
          }
          continue;
        }

        consecutiveExisting = 0;
        const url =
          item.url?.trim() ||
          `https://play.google.com/store/apps/details?id=${encodeURIComponent(app.appId)}&reviewId=${encodeURIComponent(externalId)}`;

        results.push({
          external_id: externalId,
          url,
          content,
          rating_or_score: score,
          posted_at: normalizeDate(item.date),
        });
        appCollected += 1;
        pageMatched += 1;
      }

      const nextToken = response?.nextPaginationToken ?? undefined;
      const willContinueNextPage =
        !appStoppedEarly &&
        results.length < maxItems &&
        appCollected < perAppQuota &&
        page < maxPages &&
        Boolean(nextToken) &&
        nextToken !== nextPaginationToken &&
        batch.length > 0;

      log(
        `[playstore] ${app.appId} page ${page}: fetched ${batch.length}, matched ${pageMatched}${pageSkippedExisting > 0 ? `, skippedExisting ${pageSkippedExisting}` : ''} (${results.length}/${maxItems} total)${pageMatched === 0 && pageSkippedExisting > 0 && willContinueNextPage ? ' — melewati review lama, lanjut halaman berikutnya...' : ''}`,
        'info'
      );

      if (appStoppedEarly) {
        log(
          `[playstore] ${app.appId}: berhenti lebih awal setelah bertemu ${consecutiveExisting} review lama berturut-turut (batas earlyStop=${earlyStopDuplicates}).`,
          'info'
        );
        break;
      }

      if (!nextToken || nextToken === nextPaginationToken || batch.length === 0) break;
      nextPaginationToken = nextToken;
    }
  }

  log(`[playstore] Finished scraping: ${results.length} review(s) collected`, 'success');
  return results;
}
