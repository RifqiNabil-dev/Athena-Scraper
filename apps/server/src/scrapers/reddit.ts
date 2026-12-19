import { chromium, type BrowserContext } from 'playwright';
import { env } from '../config/env.js';
import { getBrowserProfilePath } from '../config/paths.js';
import { withBrowserLock } from '../services/browserLock.js';
import { getSocialProfileStatus } from './playwrightSocial.js';
import type { NormalizedRawPost, ScrapeLogger } from './types.js';

export const DEFAULT_REDDIT_USER_AGENT =
  'windows:com.athena.painpoint:v0.2.0 (by /u/athena_local_research)';
export const REDDIT_PAGE_DELAY_MS = 2000;
export const REDDIT_RSS_SPLIT_DELAY_MS = 1500;

let hasSeenDirectJson403 = false;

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

function resolveRedditBaseUrl(): string {
  return (process.env.REDDIT_BASE_URL || 'https://www.reddit.com').replace(/\/+$/, '');
}

function isRealRedditBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'reddit.com' || host.endsWith('.reddit.com');
  } catch {
    return false;
  }
}

function buildRedditUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  after?: string;
  baseUrl?: string;
  format?: 'json' | 'rss';
}): string {
  const {
    subreddits,
    searchQuery,
    sort,
    timeFilter,
    pageLimit,
    after,
    baseUrl: baseOverride,
    format = 'json',
  } = params;
  const baseUrl = (baseOverride ?? resolveRedditBaseUrl()).replace(/\/+$/, '');
  const queryParams = new URLSearchParams({
    limit: String(pageLimit),
  });

  if (format === 'json') {
    queryParams.set('raw_json', '1');
  }

  if (after) {
    queryParams.set('after', after);
  }

  const ext = format === 'rss' ? '.rss' : '.json';

  if (searchQuery) {
    queryParams.set('q', searchQuery);
    queryParams.set('sort', sort);
    queryParams.set('t', timeFilter);
    if (subreddits.length > 0) {
      queryParams.set('restrict_sr', '1');
      return `${baseUrl}/r/${subreddits.join('+')}/search${ext}?${queryParams.toString()}`;
    }
    return `${baseUrl}/search${ext}?${queryParams.toString()}`;
  }

  return `${baseUrl}/r/${subreddits.join('+')}/new${ext}?${queryParams.toString()}`;
}

function buildOldRedditHtmlUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  after?: string;
}): string {
  const { subreddits, searchQuery, sort, timeFilter, after } = params;
  const queryParams = new URLSearchParams();
  if (after) {
    queryParams.set('after', after);
  }

  if (searchQuery) {
    queryParams.set('q', searchQuery);
    queryParams.set('sort', sort);
    queryParams.set('t', timeFilter);
    if (subreddits.length > 0) {
      queryParams.set('restrict_sr', 'on');
      return `https://old.reddit.com/r/${subreddits.join('+')}/search?${queryParams.toString()}`;
    }
    return `https://old.reddit.com/search?${queryParams.toString()}`;
  }

  const qs = queryParams.toString();
  return `https://old.reddit.com/r/${subreddits.join('+')}/new/${qs ? `?${qs}` : ''}`;
}

function buildModernRedditHtmlUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
}): string {
  const { subreddits, searchQuery, sort, timeFilter } = params;
  const queryParams = new URLSearchParams();

  if (searchQuery) {
    queryParams.set('q', searchQuery);
    queryParams.set('sort', sort);
    queryParams.set('t', timeFilter);
    if (subreddits.length > 0) {
      queryParams.set('restrict_sr', '1');
      return `https://www.reddit.com/r/${subreddits.join('+')}/search/?${queryParams.toString()}`;
    }
    return `https://www.reddit.com/search/?${queryParams.toString()}`;
  }

  return `https://www.reddit.com/r/${subreddits.join('+')}/new/`;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function unwrapCdataOrDecodeXml(raw: string): string {
  const trimmed = raw.trim();
  const cdataMatch = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdataMatch) {
    return cdataMatch[1];
  }
  return decodeXmlEntities(trimmed);
}

function extractAtomContentText(rawContentXml: string): string {
  if (!rawContentXml) return '';
  const decodedHtml = unwrapCdataOrDecodeXml(rawContentXml);

  // Reddit Atom self-posts wrap body markdown HTML between <!-- SC_OFF --> and <!-- SC_ON -->
  let workingHtml = decodedHtml;
  const scMatch = workingHtml.match(/<!--\s*SC_OFF\s*-->([\s\S]*?)<!--\s*SC_ON\s*-->/i);
  if (scMatch) {
    workingHtml = scMatch[1];
  } else {
    // Strip Reddit Atom boilerplate footer ("submitted by /u/... [link] [comments]")
    workingHtml = workingHtml.replace(
      /\s*submitted by[\s\S]*$/i,
      ''
    );
  }

  const withLineBreaks = workingHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|blockquote|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const plainText = decodeXmlEntities(withLineBreaks)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleanBodyText(plainText);
}

function normalizeRedditFullname(rawId?: string, linkUrl?: string): string {
  const trimmed = (rawId ?? '').trim();
  if (/^t3_[A-Za-z0-9]+$/i.test(trimmed)) {
    return trimmed;
  }

  const urlMatch = (linkUrl ?? '').match(/\/comments\/([A-Za-z0-9]+)/i);
  if (urlMatch) {
    return `t3_${urlMatch[1]}`;
  }

  const idMatch = trimmed.match(/\/comments\/([A-Za-z0-9]+)/i);
  if (idMatch) {
    return `t3_${idMatch[1]}`;
  }

  if (/^[A-Za-z0-9]{4,16}$/.test(trimmed)) {
    return `t3_${trimmed}`;
  }

  return '';
}

function normalizeRedditUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return `https://www.reddit.com${trimmed}`;
  }
  return trimmed.replace(/^https?:\/\/(?:old|np|m)\.reddit\.com\b/i, 'https://www.reddit.com');
}

export function parseRedditAtomFeed(
  xmlText: string,
  fallbackSubreddit?: string
): { entries: NormalizedRawPost[]; lastFullname?: string } {
  const entries: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();
  let lastFullname: string | undefined;

  const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;

  while ((match = entryRegex.exec(xmlText)) !== null) {
    const block = match[1];

    const idRaw = block.match(/<id\b[^>]*>([\s\S]*?)<\/id>/i)?.[1] ?? '';
    const titleRaw = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const updatedRaw =
      block.match(/<published\b[^>]*>([\s\S]*?)<\/published>/i)?.[1] ??
      block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i)?.[1] ??
      '';
    const contentRaw = block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1] ?? '';

    let hrefRaw = '';
    const linkMatches = block.matchAll(/<link\b[^>]*>/gi);
    for (const lm of linkMatches) {
      const tag = lm[0];
      const href = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const val = href?.[1] ?? href?.[2] ?? '';
      if (val) {
        hrefRaw = decodeXmlEntities(val);
        if (hrefRaw.includes('/comments/')) break;
      }
    }

    const externalId = normalizeRedditFullname(unwrapCdataOrDecodeXml(idRaw), hrefRaw);
    if (externalId) {
      lastFullname = externalId;
    }
    if (!externalId || seenIds.has(externalId)) continue;

    const title = cleanBodyText(unwrapCdataOrDecodeXml(titleRaw));
    const bodyText = extractAtomContentText(contentRaw);
    if (!title && !bodyText) continue;

    const categoryMatch = block.match(
      /<category\b[^>]*\bterm\s*=\s*(?:"([^"]*)"|'([^']*)')/i
    );
    const urlSubMatch = hrefRaw.match(/\/r\/([A-Za-z0-9_]+)\//i);
    const subreddit =
      (categoryMatch?.[1] ?? categoryMatch?.[2] ?? urlSubMatch?.[1] ?? fallbackSubreddit ?? '')
        .trim()
        .replace(/^\/?r\//i, '');

    const subredditPrefix = subreddit ? `[r/${subreddit}] ` : '';
    const combinedBody = title && bodyText && bodyText !== title
      ? `${title}\n\n${bodyText}`
      : title || bodyText;
    const content = `${subredditPrefix}${combinedBody}`.slice(0, 10000);

    const postUrl = normalizeRedditUrl(hrefRaw) || `https://www.reddit.com/comments/${externalId.slice(3)}/`;

    let postedAt: string | null = null;
    const cleanDate = unwrapCdataOrDecodeXml(updatedRaw).trim();
    if (cleanDate) {
      const dt = new Date(cleanDate);
      if (!Number.isNaN(dt.getTime())) {
        postedAt = dt.toISOString();
      }
    }
    if (!postedAt) {
      postedAt = new Date().toISOString();
    }

    seenIds.add(externalId);
    entries.push({
      external_id: externalId,
      url: postUrl,
      content,
      rating_or_score: null,
      posted_at: postedAt,
    });
  }

  return { entries, lastFullname };
}

function collectListingPosts(
  payload: RedditListingResponse,
  results: NormalizedRawPost[],
  seenIds: Set<string>,
  maxItems: number
): { receivedCount: number; matchedCount: number; after?: string } {
  const children = Array.isArray(payload?.data?.children) ? payload.data.children : [];
  let matchedCount = 0;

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
      : normalizeRedditUrl(post.url ?? '');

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
    matchedCount += 1;
  }

  return {
    receivedCount: children.length,
    matchedCount,
    after: payload?.data?.after ?? undefined,
  };
}

class RedditHttp403Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedditHttp403Error';
  }
}

class RedditRssHttp404Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedditRssHttp404Error';
  }
}

async function fetchRssPagesForSubreddits(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  maxPages: number;
  maxItems: number;
  userAgent: string;
  baseUrl: string;
  targetDesc: string;
  results: NormalizedRawPost[];
  seenIds: Set<string>;
  log: ScrapeLogger;
}): Promise<void> {
  const {
    subreddits,
    searchQuery,
    sort,
    timeFilter,
    pageLimit,
    maxPages,
    maxItems,
    userAgent,
    baseUrl,
    targetDesc,
    results,
    seenIds,
    log,
  } = params;

  const defaultSub = subreddits.length === 1 ? subreddits[0] : undefined;
  let after: string | undefined;

  for (let page = 1; page <= maxPages; page += 1) {
    if (results.length >= maxItems) break;

    if (page > 1) {
      log(
        `[reddit][rss] Waiting ${REDDIT_PAGE_DELAY_MS}ms before fetching RSS page ${page}...`,
        'info'
      );
      await sleep(REDDIT_PAGE_DELAY_MS);
    }

    const rssUrl = buildRedditUrl({
      subreddits,
      searchQuery,
      sort,
      timeFilter,
      pageLimit,
      after,
      baseUrl,
      format: 'rss',
    });

    log(`[reddit][rss] Fetching RSS page ${page}: ${targetDesc}`, 'info');
    let response = await fetchWithTimeout(
      rssUrl,
      userAgent,
      'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
    );

    if (response.status === 429) {
      const retryAfterHeader = Number(response.headers.get('retry-after'));
      const waitMs =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? Math.min(15000, Math.max(3000, retryAfterHeader * 1000))
          : 5000;
      log(
        `[reddit][rss] Rate limited (429). Waiting ${waitMs}ms before retrying once...`,
        'warn'
      );
      await sleep(waitMs);
      response = await fetchWithTimeout(
        rssUrl,
        userAgent,
        'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
      );
    }

    if (response.status === 403) {
      throw new RedditHttp403Error('Reddit RSS endpoint returned HTTP 403 Blocked');
    }

    if (response.status === 404) {
      throw new RedditRssHttp404Error(
        `Reddit RSS endpoint returned HTTP 404 ${response.statusText || 'Not Found'}`
      );
    }

    if (!response.ok) {
      throw new Error(
        `Reddit RSS endpoint returned HTTP ${response.status} ${response.statusText}`
      );
    }

    const xmlText = await response.text();
    const { entries, lastFullname } = parseRedditAtomFeed(xmlText, defaultSub);

    let pageAdded = 0;
    for (const entry of entries) {
      if (results.length >= maxItems) break;
      if (seenIds.has(entry.external_id)) continue;
      seenIds.add(entry.external_id);
      results.push(entry);
      pageAdded += 1;
    }

    log(
      `[reddit][rss] Page ${page} (${targetDesc}): parsed ${entries.length} Atom entries, collected ${pageAdded} (${results.length}/${maxItems} total)`,
      'info'
    );

    if (!lastFullname || lastFullname === after || entries.length === 0 || pageAdded === 0) {
      break;
    }
    after = lastFullname;
  }
}

export async function scrapeRedditViaRss(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  maxPages: number;
  maxItems: number;
  userAgent: string;
  baseUrl: string;
  targetDesc: string;
  log: ScrapeLogger;
}): Promise<NormalizedRawPost[]> {
  const {
    subreddits,
    searchQuery,
    sort,
    timeFilter,
    pageLimit,
    maxPages,
    maxItems,
    userAgent,
    baseUrl,
    targetDesc,
    log,
  } = params;

  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();

  try {
    await fetchRssPagesForSubreddits({
      subreddits,
      searchQuery,
      sort,
      timeFilter,
      pageLimit,
      maxPages,
      maxItems,
      userAgent,
      baseUrl,
      targetDesc,
      results,
      seenIds,
      log,
    });
    return results;
  } catch (err) {
    if (!(err instanceof RedditRssHttp404Error) || subreddits.length <= 1) {
      throw err;
    }

    const splitSubs = subreddits.slice(0, 3);
    log(
      `[reddit][rss] Multi-subreddit RSS (${targetDesc}) mengembalikan HTTP 404. Memecah request .rss per subreddit (maks ${splitSubs.length} subreddit pertama: ${splitSubs.map((s) => `r/${s}`).join(', ')}, jeda ${REDDIT_RSS_SPLIT_DELAY_MS}ms)...`,
      'warn'
    );

    let anySubSucceeded = false;
    let lastSplitErr: unknown = err;
    const pagesPerSub = Math.max(1, Math.min(2, maxPages));

    for (let i = 0; i < splitSubs.length; i += 1) {
      if (results.length >= maxItems) break;
      if (i > 0) {
        log(
          `[reddit][rss] Menunggu ${REDDIT_RSS_SPLIT_DELAY_MS}ms sebelum request .rss untuk r/${splitSubs[i]}...`,
          'info'
        );
        await sleep(REDDIT_RSS_SPLIT_DELAY_MS);
      }

      const sub = splitSubs[i];
      try {
        await fetchRssPagesForSubreddits({
          subreddits: [sub],
          searchQuery,
          sort,
          timeFilter,
          pageLimit,
          maxPages: pagesPerSub,
          maxItems,
          userAgent,
          baseUrl,
          targetDesc: `r/${sub}`,
          results,
          seenIds,
          log,
        });
        anySubSucceeded = true;
      } catch (subErr) {
        if (subErr instanceof RedditHttp403Error) {
          throw subErr;
        }
        lastSplitErr = subErr;
        const msg = subErr instanceof Error ? subErr.message : String(subErr);
        log(`[reddit][rss] Permintaan .rss untuk r/${sub} gagal (${msg}); lanjut subreddit berikutnya.`, 'warn');
      }
    }

    if (!anySubSucceeded) {
      throw lastSplitErr instanceof Error
        ? lastSplitErr
        : new Error('Reddit RSS per-subreddit fallback returned HTTP 404');
    }

    return results;
  }
}

function buildRedditChromiumArgs(): string[] {
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--no-default-browser-check',
    '--no-first-run',
    '--disable-dev-shm-usage',
  ];

  if (process.env.PLAYWRIGHT_NO_SANDBOX === 'true') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  return args;
}

async function scrapeRedditViaPlaywright(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  maxPages: number;
  maxItems: number;
  baseUrl: string;
  targetDesc: string;
  log: ScrapeLogger;
}): Promise<NormalizedRawPost[]> {
  const {
    subreddits,
    searchQuery,
    sort,
    timeFilter,
    pageLimit,
    maxPages,
    maxItems,
    baseUrl,
    targetDesc,
    log,
  } = params;

  return withBrowserLock(
    'reddit-playwright',
    async () => {
      const profileDir = getBrowserProfilePath('reddit');
      const headless = env.PLAYWRIGHT_HEADLESS;
      log(
        `[reddit][playwright] Meluncurkan Chromium (headless=${headless}) memakai profil browser-profile/reddit...`,
        'info'
      );

      let context: BrowserContext | null = null;
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          headless,
          viewport: { width: 1280, height: 850 },
          args: buildRedditChromiumArgs(),
          ignoreDefaultArgs: ['--enable-automation'],
        });

        const page = context.pages()[0] ?? (await context.newPage());
        const results: NormalizedRawPost[] = [];
        const seenIds = new Set<string>();
        const profileInitialized = getSocialProfileStatus('reddit').initialized;
        let blockedCount = 0;
        let sawNetworkSecurityBlock = false;

        // Strategy A: Try .json endpoint inside real Chromium browser
        let jsonWorked = false;
        let after: string | undefined;
        for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
          if (results.length >= maxItems) break;
          if (pageNum > 1) {
            await sleep(REDDIT_PAGE_DELAY_MS);
          }

          const jsonUrl = buildRedditUrl({
            subreddits,
            searchQuery,
            sort,
            timeFilter,
            pageLimit,
            after,
            baseUrl,
            format: 'json',
          });

          log(
            `[reddit][playwright] Membuka .json di Chromium (halaman ${pageNum}): ${targetDesc}`,
            'info'
          );
          const navRes = await page.goto(jsonUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 35_000,
          });
          const navStatus = navRes?.status() ?? 0;

          const rawText = await page
            .evaluate(() => {
              const pre = document.querySelector('pre');
              return (pre ? pre.textContent : document.body ? document.body.innerText : '') || '';
            })
            .catch(() => '');

          if (/blocked by network security/i.test(rawText)) {
            sawNetworkSecurityBlock = true;
            blockedCount += 1;
            break;
          }

          if (
            navStatus === 403 ||
            /whoa there, pardner|you've been blocked|prove your humanity/i.test(rawText)
          ) {
            blockedCount += 1;
            break;
          }

          const trimmed = rawText.trim();
          if (!trimmed.startsWith('{')) {
            break;
          }

          let payload: RedditListingResponse | null = null;
          try {
            payload = JSON.parse(trimmed) as RedditListingResponse;
          } catch {
            payload = null;
          }

          if (!payload || !Array.isArray(payload.data?.children)) {
            break;
          }

          jsonWorked = true;
          const summary = collectListingPosts(payload, results, seenIds, maxItems);
          log(
            `[reddit][playwright] JSON page ${pageNum}: received ${summary.receivedCount}, collected ${summary.matchedCount} (${results.length}/${maxItems} total)`,
            'info'
          );

          after = summary.after;
          if (!after || summary.receivedCount === 0) break;
        }

        if (jsonWorked) {
          return results;
        }

        // Strategy B: Fallback to old.reddit.com HTML search/listing inside real Chromium
        let nextHtmlUrl: string | null = buildOldRedditHtmlUrl({
          subreddits,
          searchQuery,
          sort,
          timeFilter,
        });
        const defaultSub = subreddits.length === 1 ? subreddits[0] : '';
        let oldRedditBlocked = false;

        for (let pageNum = 1; pageNum <= maxPages && nextHtmlUrl; pageNum += 1) {
          if (results.length >= maxItems) break;
          if (pageNum > 1) {
            await sleep(REDDIT_PAGE_DELAY_MS);
          }

          log(
            `[reddit][playwright] Membuka old.reddit.com HTML (halaman ${pageNum}): ${targetDesc}`,
            'info'
          );
          const navRes = await page.goto(nextHtmlUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 35_000,
          });
          const navStatus = navRes?.status() ?? 0;
          if (navStatus === 403) {
            const bodyPreview = await page
              .evaluate(() => (document.body ? document.body.innerText : '').slice(0, 1000))
              .catch(() => '');
            if (/blocked by network security/i.test(bodyPreview)) {
              sawNetworkSecurityBlock = true;
            }
            oldRedditBlocked = true;
            blockedCount += 1;
            break;
          }

          const extracted = await page.evaluate((fallbackSub) => {
            const items: Array<{
              external_id: string;
              url: string;
              title: string;
              body: string;
              subreddit: string;
              score: number | null;
              posted_at: string | null;
            }> = [];
            const localSeen = new Set<string>();

            // 1. old.reddit.com search results (.search-result & .search-result-link)
            const searchNodes = document.querySelectorAll('.search-result, .search-result-link');
            for (let i = 0; i < searchNodes.length; i += 1) {
              const el = searchNodes[i];
              if (
                el.classList.contains('promoted') ||
                el.classList.contains('promotedlink') ||
                el.getAttribute('data-promoted') === 'true'
              ) {
                continue;
              }
              const titleLink = el.querySelector(
                'a.search-title, header a, a.search-link'
              ) as HTMLAnchorElement | null;
              const commentsLink = el.querySelector(
                'a.search-comments, a[href*="/comments/"]'
              ) as HTMLAnchorElement | null;
              const href =
                (commentsLink && commentsLink.getAttribute('href')) ||
                (titleLink && titleLink.getAttribute('href')) ||
                '';
              const fullnameAttr = (el.getAttribute('data-fullname') || '').trim();
              const idMatch = href.match(/\/comments\/([A-Za-z0-9]+)/i);
              const externalId = /^t3_[A-Za-z0-9]+$/i.test(fullnameAttr)
                ? fullnameAttr
                : idMatch
                  ? `t3_${idMatch[1]}`
                  : '';
              if (!externalId || localSeen.has(externalId)) continue;

              const title = (titleLink ? titleLink.textContent : '')?.trim() || '';
              const bodyEl = el.querySelector(
                '.search-result-body .md, .search-expando .md, .search-result-body'
              );
              const body = (bodyEl ? bodyEl.textContent : '')?.trim() || '';
              if (!title && !body) continue;

              const subLink = el.querySelector('a.search-subreddit-link, a.subreddit');
              const subText =
                (subLink ? subLink.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';
              const subUrlMatch = href.match(/\/r\/([A-Za-z0-9_]+)\//i);
              const subreddit = subText || (subUrlMatch ? subUrlMatch[1] : fallbackSub);

              let score: number | null = null;
              const scoreEl = el.querySelector('.search-score, .score.unvoted, .score');
              if (scoreEl) {
                const m = (scoreEl.textContent || '').replace(/,/g, '').match(/-?\d+/);
                if (m) {
                  const n = Number(m[0]);
                  if (Number.isFinite(n)) score = n;
                }
              }

              const timeEl = el.querySelector('time[datetime]');
              const postedAt = timeEl ? timeEl.getAttribute('datetime') : null;

              localSeen.add(externalId);
              items.push({
                external_id: externalId,
                url: href,
                title,
                body,
                subreddit,
                score,
                posted_at: postedAt,
              });
            }

            // 2. old.reddit.com listing (.thing.link & div.thing[data-fullname^="t3_"])
            const things = document.querySelectorAll(
              '.thing.link, div.thing[data-fullname^="t3_"]'
            );
            for (let i = 0; i < things.length; i += 1) {
              const el = things[i];
              if (
                el.classList.contains('promoted') ||
                el.classList.contains('promotedlink') ||
                el.getAttribute('data-promoted') === 'true'
              ) {
                continue;
              }
              const titleEl = el.querySelector('a.title, p.title a, a.search-title');
              const commentsEl = el.querySelector('a.comments, a[href*="/comments/"]');
              const permalink =
                el.getAttribute('data-permalink') ||
                (commentsEl ? commentsEl.getAttribute('href') : '') ||
                (titleEl ? titleEl.getAttribute('href') : '') ||
                '';

              const fullnameAttr = (el.getAttribute('data-fullname') || '').trim();
              const domIdMatch = (el.getAttribute('id') || '').match(/thing_(t3_[A-Za-z0-9]+)/i);
              const classMatch = (el.className || '').match(/\bid-(t3_[A-Za-z0-9]+)\b/i);
              const urlIdMatch = permalink.match(/\/comments\/([A-Za-z0-9]+)/i);
              const externalId = /^t3_[A-Za-z0-9]+$/i.test(fullnameAttr)
                ? fullnameAttr
                : domIdMatch
                  ? domIdMatch[1]
                  : classMatch
                    ? classMatch[1]
                    : urlIdMatch
                      ? `t3_${urlIdMatch[1]}`
                      : '';
              if (!externalId || localSeen.has(externalId)) continue;

              const title = (titleEl ? titleEl.textContent : '')?.trim() || '';
              const bodyEl = el.querySelector('.expando .md, .usertext-body .md');
              const body = (bodyEl ? bodyEl.textContent : '')?.trim() || '';
              if (!title && !body) continue;

              const subLink = el.querySelector('a.subreddit');
              const subLinkText =
                (subLink ? subLink.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';
              const subUrlMatch = permalink.match(/\/r\/([A-Za-z0-9_]+)\//i);
              const subreddit = (
                el.getAttribute('data-subreddit') ||
                subLinkText ||
                (subUrlMatch ? subUrlMatch[1] : '') ||
                fallbackSub ||
                ''
              ).trim();

              let score: number | null = null;
              const rawScore = el.getAttribute('data-score');
              if (rawScore !== null) {
                const parsedScore = Number(rawScore);
                if (Number.isFinite(parsedScore)) score = parsedScore;
              } else {
                const scoreEl = el.querySelector('.score.unvoted, .score');
                if (scoreEl) {
                  const m = (scoreEl.textContent || '').replace(/,/g, '').match(/-?\d+/);
                  if (m) {
                    const n = Number(m[0]);
                    if (Number.isFinite(n)) score = n;
                  }
                }
              }

              const timeEl = el.querySelector('time[datetime]');
              const postedAt = timeEl ? timeEl.getAttribute('datetime') : null;

              localSeen.add(externalId);
              items.push({
                external_id: externalId,
                url: permalink,
                title,
                body,
                subreddit,
                score,
                posted_at: postedAt,
              });
            }

            const nextLink = document.querySelector(
              'a[rel*="next"], span.nextprev a[rel*="next"]'
            ) as HTMLAnchorElement | null;
            const nextHref = nextLink ? nextLink.href : null;
            const pageText = (document.body ? document.body.innerText : '').slice(0, 1000);
            const sawNetworkSecurity = /blocked by network security/i.test(pageText);
            const looksBlocked =
              sawNetworkSecurity ||
              /whoa there, pardner|you've been blocked|prove your humanity/i.test(pageText);

            return { items, nextHref, looksBlocked, sawNetworkSecurity };
          }, defaultSub);

          if (extracted.sawNetworkSecurity) {
            sawNetworkSecurityBlock = true;
          }
          if (extracted.looksBlocked && extracted.items.length === 0) {
            oldRedditBlocked = true;
            blockedCount += 1;
            break;
          }

          let pageAdded = 0;
          for (const item of extracted.items) {
            if (results.length >= maxItems) break;
            if (seenIds.has(item.external_id)) continue;

            const title = cleanBodyText(item.title);
            const body = cleanBodyText(item.body);
            if (!title && !body) continue;

            const subredditPrefix = item.subreddit ? `[r/${item.subreddit}] ` : '';
            const combined = title && body ? `${title}\n\n${body}` : title || body;
            const content = `${subredditPrefix}${combined}`.slice(0, 10000);
            const postUrl =
              normalizeRedditUrl(item.url) ||
              `https://www.reddit.com/comments/${item.external_id.slice(3)}/`;

            let postedAt: string | null = null;
            if (item.posted_at) {
              const dt = new Date(item.posted_at);
              if (!Number.isNaN(dt.getTime())) {
                postedAt = dt.toISOString();
              }
            }
            if (!postedAt) {
              postedAt = new Date().toISOString();
            }

            seenIds.add(item.external_id);
            results.push({
              external_id: item.external_id,
              url: postUrl,
              content,
              rating_or_score: item.score,
              posted_at: postedAt,
            });
            pageAdded += 1;
          }

          log(
            `[reddit][playwright] old.reddit.com HTML page ${pageNum}: found ${extracted.items.length}, collected ${pageAdded} (${results.length}/${maxItems} total)`,
            'info'
          );

          if (!extracted.nextHref || extracted.items.length === 0 || pageAdded === 0) {
            break;
          }
          nextHtmlUrl = extracted.nextHref;
        }

        // Strategy C: If old.reddit.com returned 0 items without block screen (or logged-in profile is ready),
        // load www.reddit.com HTML in the same Chromium session and extract shreddit-post / a[href*="/comments/"]
        if (results.length === 0 && (!oldRedditBlocked || profileInitialized)) {
          const modernUrl = buildModernRedditHtmlUrl({
            subreddits,
            searchQuery,
            sort,
            timeFilter,
          });
          log(
            `[reddit][playwright] old.reddit.com menghasilkan 0 item; membuka www.reddit.com HTML di Chromium yang sama: ${targetDesc}`,
            'info'
          );

          const navRes = await page.goto(modernUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 35_000,
          });
          const navStatus = navRes?.status() ?? 0;

          if (navStatus === 403) {
            const bodyPreview = await page
              .evaluate(() => (document.body ? document.body.innerText : '').slice(0, 1000))
              .catch(() => '');
            if (/blocked by network security/i.test(bodyPreview)) {
              sawNetworkSecurityBlock = true;
            }
            blockedCount += 1;
          } else {
            await page
              .locator('shreddit-post, a[href*="/comments/"]')
              .first()
              .waitFor({ state: 'attached', timeout: 8_000 })
              .catch(() => {});

            const modernExtracted = await page.evaluate((fallbackSub) => {
              const items: Array<{
                external_id: string;
                url: string;
                title: string;
                body: string;
                subreddit: string;
                score: number | null;
                posted_at: string | null;
              }> = [];
              const localSeen = new Set<string>();

              // 1. shreddit-post elements
              const shredditPosts = document.querySelectorAll('shreddit-post');
              for (let i = 0; i < shredditPosts.length; i += 1) {
                const el = shredditPosts[i];
                const rawId = (el.getAttribute('id') || '').trim();
                const permalink = (
                  el.getAttribute('permalink') ||
                  el.getAttribute('content-href') ||
                  ''
                ).trim();
                const idMatch = permalink.match(/\/comments\/([A-Za-z0-9]+)/i);
                const externalId = /^t3_[A-Za-z0-9]+$/i.test(rawId)
                  ? rawId
                  : idMatch
                    ? `t3_${idMatch[1]}`
                    : '';
                if (!externalId || localSeen.has(externalId)) continue;

                const titleEl = el.querySelector(
                  '[slot="title"], h1, h2, h3, a[id^="post-title"]'
                ) as HTMLElement | null;
                const title =
                  (el.getAttribute('post-title') || '').trim() ||
                  (titleEl ? titleEl.innerText || titleEl.textContent || '' : '').trim();
                const bodySlot = el.querySelector(
                  '[slot="text-body"], [data-click-id="text"]'
                ) as HTMLElement | null;
                const body = (bodySlot ? bodySlot.innerText || bodySlot.textContent || '' : '').trim();
                if (!title && !body) continue;

                const subUrlMatch = permalink.match(/\/r\/([A-Za-z0-9_]+)\//i);
                const subreddit = (
                  el.getAttribute('subreddit-prefixed-name') ||
                  el.getAttribute('subreddit-name') ||
                  (subUrlMatch ? subUrlMatch[1] : '') ||
                  fallbackSub ||
                  ''
                )
                  .trim()
                  .replace(/^\/?r\//i, '');
                const rawScore = el.getAttribute('score');
                const parsedScore = rawScore !== null ? Number(rawScore) : NaN;
                const score = Number.isFinite(parsedScore) ? parsedScore : null;
                const timeEl = el.querySelector('time[datetime]');
                const postedAt =
                  el.getAttribute('created-timestamp') ||
                  (timeEl ? timeEl.getAttribute('datetime') : null);

                localSeen.add(externalId);
                items.push({
                  external_id: externalId,
                  url: permalink,
                  title,
                  body,
                  subreddit,
                  score,
                  posted_at: postedAt,
                });
              }

              // 2. Modern search result links a[href*="/comments/"]
              const anchors = document.querySelectorAll('a[href*="/comments/"]');
              for (let i = 0; i < anchors.length; i += 1) {
                const anchor = anchors[i] as HTMLAnchorElement;
                const href = (anchor.getAttribute('href') || '').trim();
                const idMatch = href.match(/\/comments\/([A-Za-z0-9]+)/i);
                if (!idMatch) continue;
                const postId = idMatch[1];
                const externalId = `t3_${postId}`;
                if (localSeen.has(externalId)) continue;

                let container = anchor.closest(
                  '[data-testid="search-post-unit"], [data-testid="search-sdui-post"], article, shreddit-post, [data-testid="post-container"]'
                ) as HTMLElement | null;

                if (!container) {
                  let cur: HTMLElement | null = anchor.parentElement;
                  for (let depth = 0; depth < 6 && cur; depth += 1) {
                    const innerLinks = cur.querySelectorAll('a[href*="/comments/"]');
                    let hasOtherPost = false;
                    for (let k = 0; k < innerLinks.length; k += 1) {
                      const innerHref = innerLinks[k].getAttribute('href') || '';
                      const im = innerHref.match(/\/comments\/([A-Za-z0-9]+)/i);
                      if (im && im[1].toLowerCase() !== postId.toLowerCase()) {
                        hasOtherPost = true;
                        break;
                      }
                    }
                    if (hasOtherPost) break;
                    container = cur;
                    cur = cur.parentElement;
                  }
                }

                let title = '';
                if (container) {
                  const titleNode = container.querySelector(
                    '[data-testid="post-title-text"], [data-testid="post-title"], h1, h2, h3, [slot="title"]'
                  ) as HTMLElement | null;
                  if (titleNode) {
                    title = (titleNode.innerText || titleNode.textContent || '').trim();
                  }
                }

                if (!title) {
                  let bestAnchorText = '';
                  const scopeLinks = container
                    ? container.querySelectorAll('a[href*="/comments/"]')
                    : [anchor];
                  for (let k = 0; k < scopeLinks.length; k += 1) {
                    const aEl = scopeLinks[k] as HTMLElement;
                    const t = (aEl.innerText || aEl.textContent || '').trim();
                    if (!t) continue;
                    if (/^\d+\s+(?:comments?|komentar)$/i.test(t)) continue;
                    if (/^(?:view post|lihat postingan|share|bagikan)$/i.test(t)) continue;
                    if (t.length > bestAnchorText.length) {
                      bestAnchorText = t;
                    }
                  }
                  title = bestAnchorText;
                }

                let body = '';
                if (container) {
                  const bodyNodes = container.querySelectorAll(
                    '[data-testid="search-post-body"], [slot="text-body"], p'
                  );
                  const bodyParts: string[] = [];
                  for (let b = 0; b < bodyNodes.length; b += 1) {
                    const bn = bodyNodes[b] as HTMLElement;
                    const bt = (bn.innerText || bn.textContent || '').trim();
                    if (!bt || bt === title) continue;
                    if (/^\d+\s+(?:comments?|votes?|upvotes?)$/i.test(bt)) continue;
                    if (!bodyParts.includes(bt)) {
                      bodyParts.push(bt);
                    }
                  }
                  body = bodyParts.join('\n').trim();
                }

                if (!title && !body) continue;

                const subUrlMatch = href.match(/\/r\/([A-Za-z0-9_]+)\/comments\//i);
                const subNode = container
                  ? container.querySelector('[data-testid="subreddit-name"]')
                  : null;
                const subText = (subNode ? subNode.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';
                const subreddit = (
                  (subUrlMatch ? subUrlMatch[1] : '') ||
                  subText ||
                  fallbackSub ||
                  ''
                ).trim();

                const timeAgo = container ? container.querySelector('faceplate-timeago[ts]') : null;
                const timeEl = container ? container.querySelector('time[datetime]') : null;
                const postedAt =
                  (timeAgo ? timeAgo.getAttribute('ts') : null) ||
                  (timeEl ? timeEl.getAttribute('datetime') : null);

                localSeen.add(externalId);
                items.push({
                  external_id: externalId,
                  url: href,
                  title,
                  body,
                  subreddit,
                  score: null,
                  posted_at: postedAt,
                });
              }

              const pageText = (document.body ? document.body.innerText : '').slice(0, 1000);
              const sawNetworkSecurity = /blocked by network security/i.test(pageText);
              const looksBlocked =
                sawNetworkSecurity ||
                /whoa there, pardner|you've been blocked|prove your humanity/i.test(pageText);

              return { items, looksBlocked, sawNetworkSecurity };
            }, defaultSub);

            if (modernExtracted.sawNetworkSecurity) {
              sawNetworkSecurityBlock = true;
            }
            if (modernExtracted.looksBlocked && modernExtracted.items.length === 0) {
              blockedCount += 1;
            } else {
              let modernAdded = 0;
              for (const item of modernExtracted.items) {
                if (results.length >= maxItems) break;
                if (seenIds.has(item.external_id)) continue;

                const title = cleanBodyText(item.title);
                const body = cleanBodyText(item.body);
                if (!title && !body) continue;

                const subredditPrefix = item.subreddit ? `[r/${item.subreddit}] ` : '';
                const combined = title && body ? `${title}\n\n${body}` : title || body;
                const content = `${subredditPrefix}${combined}`.slice(0, 10000);
                const postUrl =
                  normalizeRedditUrl(item.url) ||
                  `https://www.reddit.com/comments/${item.external_id.slice(3)}/`;

                let postedAt: string | null = null;
                if (item.posted_at) {
                  const dt = new Date(item.posted_at);
                  if (!Number.isNaN(dt.getTime())) {
                    postedAt = dt.toISOString();
                  }
                }
                if (!postedAt) {
                  postedAt = new Date().toISOString();
                }

                seenIds.add(item.external_id);
                results.push({
                  external_id: item.external_id,
                  url: postUrl,
                  content,
                  rating_or_score: item.score,
                  posted_at: postedAt,
                });
                modernAdded += 1;
              }

              log(
                `[reddit][playwright] www.reddit.com HTML: found ${modernExtracted.items.length}, collected ${modernAdded} (${results.length}/${maxItems} total)`,
                'info'
              );
            }
          }
        }

        if (results.length === 0 && (blockedCount > 0 || sawNetworkSecurityBlock)) {
          const message = sawNetworkSecurityBlock
            ? 'Reddit memblokir halaman dengan pesan "blocked by network security" (HTTP 403 Blocked). Jalankan `npm run login:social -- --platform=reddit` untuk menyimpan sesi login Reddit di browser-profile/reddit lalu coba lagi.'
            : 'Reddit menolak akses HTTP 403 Blocked (termasuk layar "blocked by network security") pada .json, .rss, dan Playwright Chromium. Jalankan `npm run login:social -- --platform=reddit` untuk menyimpan sesi login Reddit.';
          throw new RedditHttp403Error(message);
        }

        return results;
      } finally {
        if (context) {
          try {
            await context.close();
            log('[reddit][playwright] Context browser Chromium berhasil ditutup.', 'info');
          } catch (closeErr) {
            const msg = closeErr instanceof Error ? closeErr.message : String(closeErr);
            log(`[reddit][playwright] Peringatan saat menutup context browser: ${msg}`, 'warn');
          }
        }
      }
    },
    {
      onWait: ({ activeHolder, queuePosition }) => {
        log(
          `[reddit][playwright] Menunggu browserLock (sedang dipakai oleh ${activeHolder ?? 'unknown'}, posisi antrean #${queuePosition})...`,
          'info'
        );
      },
    }
  );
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

  const baseUrl = resolveRedditBaseUrl();
  const realRedditHost = isRealRedditBaseUrl(baseUrl);
  const pageLimit = Math.min(100, Math.max(25, maxItems * 2));
  const maxPages = Math.min(10, Math.max(3, Math.ceil(maxItems / 15)));
  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();

  const targetDesc = subreddits.length > 0 ? `r/${subreddits.join('+')}` : 'global';
  const redditProfileReady = realRedditHost && getSocialProfileStatus('reddit').initialized;
  log(
    `[reddit] Starting scrape (${targetDesc}, query="${searchQuery || '*'}", sort=${sort}, t=${timeFilter}, maxItems=${maxItems})`,
    'info'
  );

  if (redditProfileReady && hasSeenDirectJson403) {
    log(
      '[reddit] Sesi browser-profile/reddit sudah siap & akses .json langsung sebelumnya HTTP 403 — langsung memakai Playwright Chromium...',
      'info'
    );
    const pwResults = await scrapeRedditViaPlaywright({
      subreddits,
      searchQuery,
      sort,
      timeFilter,
      pageLimit,
      maxPages,
      maxItems,
      baseUrl,
      targetDesc,
      log,
    });
    log(
      `[reddit] Finished scraping via Playwright Chromium (browser-profile/reddit): ${pwResults.length} post(s) collected`,
      'success'
    );
    return pwResults;
  }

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
      baseUrl,
      format: 'json',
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
      if (!realRedditHost) {
        throw new Error(
          'Reddit JSON endpoint returned HTTP 403 Blocked (Reddit menolak akses .json tanpa sesi dari IP/VPN saat ini)'
        );
      }

      hasSeenDirectJson403 = true;

      if (redditProfileReady) {
        log(
          '[reddit] Endpoint .json tanpa sesi mengembalikan HTTP 403, tetapi browser-profile/reddit sudah siap — langsung memakai sesi login Playwright Chromium...',
          'warn'
        );
        try {
          const pwResults = await scrapeRedditViaPlaywright({
            subreddits,
            searchQuery,
            sort,
            timeFilter,
            pageLimit,
            maxPages,
            maxItems,
            baseUrl,
            targetDesc,
            log,
          });
          log(
            `[reddit] Finished scraping via Playwright Chromium (browser-profile/reddit): ${pwResults.length} post(s) collected`,
            'success'
          );
          return pwResults;
        } catch (pwErr) {
          const pwErrMsg = pwErr instanceof Error ? pwErr.message : String(pwErr);
          if (/403|blocked by network security|Network error/i.test(pwErrMsg)) {
            throw pwErr;
          }
          log(
            `[reddit] Playwright dengan browser-profile/reddit gagal (${pwErrMsg}); mencoba cadangan RSS (.rss)...`,
            'warn'
          );
          const rssBackup = await scrapeRedditViaRss({
            subreddits,
            searchQuery,
            sort,
            timeFilter,
            pageLimit,
            maxPages,
            maxItems,
            userAgent,
            baseUrl,
            targetDesc,
            log,
          });
          log(
            `[reddit] Finished scraping via cadangan RSS (.rss): ${rssBackup.length} post(s) collected`,
            'success'
          );
          return rssBackup;
        }
      }

      log(
        '[reddit] Endpoint .json mengembalikan HTTP 403. Mencoba Fallback 1: RSS publik (.rss)...',
        'warn'
      );

      try {
        const rssResults = await scrapeRedditViaRss({
          subreddits,
          searchQuery,
          sort,
          timeFilter,
          pageLimit,
          maxPages,
          maxItems,
          userAgent,
          baseUrl,
          targetDesc,
          log,
        });
        log(
          `[reddit] Finished scraping via Fallback 1 (.rss): ${rssResults.length} post(s) collected`,
          'success'
        );
        return rssResults;
      } catch (rssErr) {
        const rssErrMsg = rssErr instanceof Error ? rssErr.message : String(rssErr);
        const isRss403 = rssErr instanceof RedditHttp403Error || /403/i.test(rssErrMsg);

        if (!isRss403) {
          log(
            `[reddit] Fallback 1 (.rss) gagal (${rssErrMsg}). Mencoba Fallback 2: Playwright Chromium...`,
            'warn'
          );
        } else {
          log(
            '[reddit] Fallback 1 (.rss) juga mengembalikan HTTP 403. Mencoba Fallback 2: Playwright Chromium (browser-profile/reddit)...',
            'warn'
          );
        }

        try {
          const pwResults = await scrapeRedditViaPlaywright({
            subreddits,
            searchQuery,
            sort,
            timeFilter,
            pageLimit,
            maxPages,
            maxItems,
            baseUrl,
            targetDesc,
            log,
          });
          log(
            `[reddit] Finished scraping via Fallback 2 (Playwright Chromium): ${pwResults.length} post(s) collected`,
            'success'
          );
          return pwResults;
        } catch (pwErr) {
          const pwErrMsg = pwErr instanceof Error ? pwErr.message : String(pwErr);
          if (/403|blocked by network security|Network error/i.test(pwErrMsg)) {
            throw pwErr;
          }
          throw new Error(
            `Reddit JSON & RSS returned HTTP 403 Blocked ("blocked by network security"), dan Fallback Playwright gagal (${pwErrMsg}). Jalankan \`npm run login:social -- --platform=reddit\`.`
          );
        }
      }
    }

    if (!response.ok) {
      throw new Error(
        `Reddit JSON endpoint returned HTTP ${response.status} ${response.statusText}`
      );
    }

    const payload = (await response.json()) as RedditListingResponse;
    const summary = collectListingPosts(payload, results, seenIds, maxItems);

    log(
      `[reddit] Page ${page}: received ${summary.receivedCount} posts, collected ${summary.matchedCount} (${results.length}/${maxItems} total)`,
      'info'
    );

    after = summary.after;
    if (!after || summary.receivedCount === 0) break;
  }

  log(`[reddit] Finished scraping: ${results.length} post(s) collected`, 'success');
  return results;
}

async function fetchWithTimeout(
  url: string,
  userAgent: string,
  accept = 'application/json'
): Promise<Response> {
  try {
    return await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent,
        Accept: accept,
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
