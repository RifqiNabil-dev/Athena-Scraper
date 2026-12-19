import type { NormalizedRawPost, ScrapeLogger } from './types.js';

export const DEFAULT_REDDIT_USER_AGENT =
  'windows:com.athena.painpoint:v0.2.0 (by /u/athena_local_research)';
export const REDDIT_PAGE_DELAY_MS = 2000;

export type RedditSort = 'relevance' | 'hot' | 'top' | 'new' | 'comments';
export type RedditTimeFilter = 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';

export interface RedditScrapeOptions {
  subreddits?: string | string[];
  keywords?: string | string[];
  query?: string;
  sort?: RedditSort;
  timeFilter?: RedditTimeFilter;
  maxItems?: number;
  userAgent?: string;
  onLog?: ScrapeLogger;
}

interface RedditPostData {
  id?: string;
  name?: string;
  subreddit?: string;
  title?: string;
  selftext?: string;
  permalink?: string;
  url?: string;
  score?: number;
  created_utc?: number;
}

interface RedditListingResponse {
  data?: {
    after?: string | null;
    children?: Array<{
      kind?: string;
      data?: RedditPostData;
    }>;
  };
}

const SUBREDDIT_REGEX = /^[A-Za-z0-9_]{2,50}$/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseSubreddits(raw?: string | string[]): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : raw.split(/[\s,;]+/);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of items) {
    const cleaned = item.trim().replace(/^\/?r\//i, '').replace(/\/+$/, '');
    if (!cleaned || !SUBREDDIT_REGEX.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }

  return result;
}

export function buildRedditSearchQuery(
  keywords?: string | string[],
  query?: string
): string {
  const directQuery = (query ?? '').trim();
  if (directQuery) return directQuery;
  if (!keywords) return '';

  if (typeof keywords === 'string') {
    const trimmed = keywords.trim();
    if (!trimmed) return '';
    if (/\s+(?:OR|AND)\s+/.test(trimmed) || !trimmed.includes(',')) {
      return trimmed;
    }
    const parts = trimmed
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    return formatTermsWithOr(parts);
  }

  const parts = keywords.map((k) => k.trim()).filter(Boolean);
  return formatTermsWithOr(parts);
}

function formatTermsWithOr(terms: string[]): string {
  if (terms.length === 0) return '';
  if (terms.length === 1) return terms[0];
  return terms
    .map((term) => {
      if (term.startsWith('"') && term.endsWith('"')) return term;
      return /\s/.test(term) ? `"${term}"` : term;
    })
    .join(' OR ');
}

function cleanBodyText(text?: string): string {
  const trimmed = (text ?? '').trim();
  if (!trimmed || trimmed === '[removed]' || trimmed === '[deleted]') return '';
  return trimmed;
}

function buildRedditUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  after?: string;
}): string {
  const { subreddits, searchQuery, sort, timeFilter, pageLimit, after } = params;
  const baseUrl = (process.env.REDDIT_BASE_URL || 'https://www.reddit.com').replace(/\/+$/, '');
  const queryParams = new URLSearchParams({
    limit: String(pageLimit),
    raw_json: '1',
  });

  if (after) {
    queryParams.set('after', after);
  }

  if (searchQuery) {
    queryParams.set('q', searchQuery);
    queryParams.set('sort', sort);
    queryParams.set('t', timeFilter);
    if (subreddits.length > 0) {
      queryParams.set('restrict_sr', '1');
      return `${baseUrl}/r/${subreddits.join('+')}/search.json?${queryParams.toString()}`;
    }
    return `${baseUrl}/search.json?${queryParams.toString()}`;
  }

  return `${baseUrl}/r/${subreddits.join('+')}/new.json?${queryParams.toString()}`;
}

export async function scrapeReddit(
  options: RedditScrapeOptions
): Promise<NormalizedRawPost[]> {
  const log: ScrapeLogger = options.onLog ?? (() => {});
  const subreddits = parseSubreddits(options.subreddits);
  const searchQuery = buildRedditSearchQuery(options.keywords, options.query);
  const sort: RedditSort = options.sort ?? 'new';
  const timeFilter: RedditTimeFilter = options.timeFilter ?? 'year';
  const maxItems = Math.max(1, Math.min(500, options.maxItems ?? 50));
  const userAgent = (
    options.userAgent ??
    process.env.REDDIT_USER_AGENT ??
    DEFAULT_REDDIT_USER_AGENT
  ).trim();

  if (subreddits.length === 0 && !searchQuery) {
    throw new Error('Reddit scraper requires at least one subreddit or search keyword');
  }

  const pageLimit = Math.min(100, Math.max(25, maxItems * 2));
  const maxPages = Math.min(10, Math.max(3, Math.ceil(maxItems / 15)));
  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();

  const targetDesc = subreddits.length > 0 ? `r/${subreddits.join('+')}` : 'global';
  log(
    `[reddit] Starting scrape (${targetDesc}, query="${searchQuery || '*'}", sort=${sort}, t=${timeFilter}, maxItems=${maxItems})`,
    'info'
  );

  let after: string | undefined;
  let requestIndex = 0;

  for (let page = 1; page <= maxPages; page += 1) {
    if (results.length >= maxItems) break;

    if (requestIndex > 0) {
      log(`[reddit] Waiting ${REDDIT_PAGE_DELAY_MS}ms before fetching page ${page}...`, 'info');
      await sleep(REDDIT_PAGE_DELAY_MS);
    }

    const url = buildRedditUrl({
      subreddits,
      searchQuery,
      sort,
      timeFilter,
      pageLimit,
      after,
    });

    log(`[reddit] Fetching page ${page}: ${targetDesc}`, 'info');
    requestIndex += 1;

    let response = await fetchWithTimeout(url, userAgent);

    if (response.status === 429) {
      const retryAfterHeader = Number(response.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
        ? Math.min(15000, Math.max(3000, retryAfterHeader * 1000))
        : 5000;
      log(`[reddit] Rate limited (429). Waiting ${waitMs}ms before retrying once...`, 'warn');
      await sleep(waitMs);
      requestIndex += 1;
      response = await fetchWithTimeout(url, userAgent);
    }

    if (response.status === 403) {
      throw new Error(
        'Reddit JSON endpoint returned HTTP 403 Blocked (Reddit menolak akses .json tanpa sesi dari IP/VPN saat ini)'
      );
    }

    if (!response.ok) {
      throw new Error(
        `Reddit JSON endpoint returned HTTP ${response.status} ${response.statusText}`
      );
    }

    const payload = (await response.json()) as RedditListingResponse;
    const children = Array.isArray(payload?.data?.children) ? payload.data.children : [];
    let pageMatched = 0;

    for (const child of children) {
      if (results.length >= maxItems) break;
      if (child?.kind !== 't3' || !child.data) continue;

      const post = child.data;
      const externalId = (post.name || (post.id ? `t3_${post.id}` : '')).trim();
      if (!externalId || seenIds.has(externalId)) continue;

      const title = cleanBodyText(post.title);
      const selftext = cleanBodyText(post.selftext);
      if (!title && !selftext) continue;

      seenIds.add(externalId);
      const subredditPrefix = post.subreddit ? `[r/${post.subreddit}] ` : '';
      const body = selftext ? `${title}\n\n${selftext}` : title;
      const content = `${subredditPrefix}${body}`.slice(0, 10000);

      const postUrl = post.permalink
        ? `https://www.reddit.com${post.permalink}`
        : (post.url ?? '').trim();

      const score =
        typeof post.score === 'number' && Number.isFinite(post.score) ? post.score : null;
      const postedAt =
        typeof post.created_utc === 'number' && post.created_utc > 0
          ? new Date(post.created_utc * 1000).toISOString()
          : null;

      results.push({
        external_id: externalId,
        url: postUrl,
        content,
        rating_or_score: score,
        posted_at: postedAt,
      });
      pageMatched += 1;
    }

    log(
      `[reddit] Page ${page}: received ${children.length} posts, collected ${pageMatched} (${results.length}/${maxItems} total)`,
      'info'
    );

    after = payload?.data?.after ?? undefined;
    if (!after || children.length === 0) break;
  }

  log(`[reddit] Finished scraping: ${results.length} post(s) collected`, 'success');
  return results;
}

async function fetchWithTimeout(url: string, userAgent: string): Promise<Response> {
  try {
    return await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Network error connecting to Reddit (${msg}). Pastikan koneksi internet aktif dan reddit.com dapat diakses.`
    );
  }
}
