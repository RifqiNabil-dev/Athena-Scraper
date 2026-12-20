import { chromium, type BrowserContext, type Page } from 'playwright';
import { env } from '../config/env.js';
import { getBrowserProfilePath } from '../config/paths.js';
import { withBrowserLock } from '../services/browserLock.js';
import {
  isTransientHttpStatus,
  isTransientNetworkError,
  withNetworkRetry,
} from '../utils/networkRetry.js';
import { getSocialProfileStatus } from './playwrightSocial.js';
import {
  DEFAULT_EARLY_STOP_DUPLICATES,
  type NormalizedRawPost,
  type ScrapeDedupeStats,
  type ScrapeLogger,
} from './types.js';

export const DEFAULT_REDDIT_USER_AGENT =
  'windows:com.athena.painpoint:v0.2.0 (by /u/athena_local_research)';
export const REDDIT_PAGE_DELAY_MS = 2000;
export const REDDIT_RSS_SPLIT_DELAY_MS = 1500;
export const REDDIT_SUBREDDIT_DELAY_MS = 1750;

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
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  onLog?: ScrapeLogger;
}

interface RedditDedupeTracker {
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates: number;
  earlyStopEnabled: boolean;
  dedupeStats?: ScrapeDedupeStats;
  skippedInRun: Set<string>;
  consecutiveExisting: number;
}

function createRedditDedupeTracker(params: {
  sort: RedditSort;
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  skippedInRun?: Set<string>;
}): RedditDedupeTracker {
  const earlyStopDuplicates =
    params.earlyStopDuplicates !== undefined && Number.isFinite(params.earlyStopDuplicates)
      ? Math.max(0, Math.trunc(params.earlyStopDuplicates))
      : DEFAULT_EARLY_STOP_DUPLICATES;
  return {
    existingIds: params.existingIds,
    earlyStopDuplicates,
    earlyStopEnabled: params.sort === 'new' && earlyStopDuplicates > 0,
    dedupeStats: params.dedupeStats,
    skippedInRun: params.skippedInRun ?? new Set<string>(),
    consecutiveExisting: 0,
  };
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

export function extractSubredditAndPostIdFromUrl(
  rawUrl: string | undefined | null,
  allowedHostnames: string[] = []
): { subreddit: string; postId: string } | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;

  let pathname = '';
  if (trimmed.startsWith('/')) {
    pathname = trimmed.replace(/[?#].*$/, '');
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const isAllowedHost =
        host === 'reddit.com' ||
        host.endsWith('.reddit.com') ||
        allowedHostnames.some((h) => h.toLowerCase() === host);
      if (!isAllowedHost) return null;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const match = pathname.match(/^\/r\/([A-Za-z0-9_]{2,50})\/comments\/([A-Za-z0-9]+)(?:\/|$)/i);
  if (!match) return null;
  return {
    subreddit: match[1],
    postId: match[2],
  };
}

export function isAllowedRedditSubreddit(
  itemSubreddit: string | undefined | null,
  targetSubreddits: string[]
): boolean {
  if (targetSubreddits.length === 0) {
    return true;
  }
  const normalizedItem = (itemSubreddit ?? '')
    .trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  if (!normalizedItem) {
    return false;
  }
  for (const target of targetSubreddits) {
    const normalizedTarget = target
      .trim()
      .replace(/^\/?r\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    if (normalizedTarget && normalizedTarget === normalizedItem) {
      return true;
    }
  }
  return false;
}

export function buildOldRedditHtmlUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  after?: string;
  baseUrl?: string;
}): string {
  const { subreddits, searchQuery, sort, timeFilter, after, baseUrl } = params;
  const oldBase =
    baseUrl && !isRealRedditBaseUrl(baseUrl)
      ? `${baseUrl.replace(/\/+$/, '')}/old`
      : 'https://old.reddit.com';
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
      return `${oldBase}/r/${subreddits.join('+')}/search?${queryParams.toString()}`;
    }
    return `${oldBase}/search?${queryParams.toString()}`;
  }

  const qs = queryParams.toString();
  return `${oldBase}/r/${subreddits.join('+')}/new/${qs ? `?${qs}` : ''}`;
}

export function buildModernRedditHtmlUrl(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  baseUrl?: string;
}): string {
  const { subreddits, searchQuery, sort, timeFilter, baseUrl } = params;
  const modernBase =
    baseUrl && !isRealRedditBaseUrl(baseUrl)
      ? baseUrl.replace(/\/+$/, '')
      : 'https://www.reddit.com';
  const queryParams = new URLSearchParams();

  if (searchQuery) {
    queryParams.set('q', searchQuery);
    queryParams.set('type', 'posts');
    queryParams.set('sort', sort);
    queryParams.set('t', timeFilter);
    if (subreddits.length > 0) {
      return `${modernBase}/r/${subreddits[0]}/search/?${queryParams.toString()}`;
    }
    return `${modernBase}/search/?${queryParams.toString()}`;
  }

  return `${modernBase}/r/${subreddits[0]}/new/`;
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
  maxItems: number,
  targetSubreddits: string[] = [],
  tracker?: RedditDedupeTracker
): {
  receivedCount: number;
  matchedCount: number;
  skippedExistingCount: number;
  stoppedEarly: boolean;
  filteredOutSubredditCount: number;
  after?: string;
} {
  const children = Array.isArray(payload?.data?.children) ? payload.data.children : [];
  let matchedCount = 0;
  let skippedExistingCount = 0;
  let stoppedEarly = false;
  let filteredOutSubredditCount = 0;

  for (const child of children) {
    if (results.length >= maxItems) break;
    if (child?.kind !== 't3' || !child.data) continue;

    const post = child.data;
    const externalId = (post.name || (post.id ? `t3_${post.id}` : '')).trim();
    if (!externalId || seenIds.has(externalId) || tracker?.skippedInRun.has(externalId)) continue;

    const urlInfo = extractSubredditAndPostIdFromUrl(post.permalink || post.url);
    const resolvedSub = (post.subreddit || urlInfo?.subreddit || '')
      .trim()
      .replace(/^\/?r\//i, '');
    if (targetSubreddits.length > 0) {
      if (
        !isAllowedRedditSubreddit(resolvedSub, targetSubreddits) ||
        (post.subreddit && !isAllowedRedditSubreddit(post.subreddit, targetSubreddits)) ||
        (urlInfo?.subreddit && !isAllowedRedditSubreddit(urlInfo.subreddit, targetSubreddits))
      ) {
        filteredOutSubredditCount += 1;
        continue;
      }
    }

    const title = cleanBodyText(post.title);
    const selftext = cleanBodyText(post.selftext);
    if (!title && !selftext) continue;

    if (tracker?.existingIds?.has(externalId)) {
      tracker.skippedInRun.add(externalId);
      if (tracker.dedupeStats) {
        tracker.dedupeStats.skippedExisting += 1;
      }
      skippedExistingCount += 1;
      tracker.consecutiveExisting += 1;
      if (tracker.earlyStopEnabled && tracker.consecutiveExisting >= tracker.earlyStopDuplicates) {
        if (tracker.dedupeStats) {
          tracker.dedupeStats.stoppedEarly = true;
        }
        stoppedEarly = true;
        break;
      }
      continue;
    }

    if (tracker) {
      tracker.consecutiveExisting = 0;
    }

    seenIds.add(externalId);
    const subredditPrefix = resolvedSub ? `[r/${resolvedSub}] ` : '';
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
    skippedExistingCount,
    stoppedEarly,
    filteredOutSubredditCount,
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
  tracker: RedditDedupeTracker;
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
    tracker,
    log,
  } = params;

  tracker.consecutiveExisting = 0;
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
      'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      log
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
        'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        log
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
    let pageSkipped = 0;
    let pageFilteredSub = 0;
    let pageStoppedEarly = false;
    for (const entry of entries) {
      if (results.length >= maxItems) break;
      if (seenIds.has(entry.external_id) || tracker.skippedInRun.has(entry.external_id)) continue;
      if (subreddits.length > 0) {
        const urlInfo = extractSubredditAndPostIdFromUrl(entry.url);
        const prefixSub = entry.content.match(/^\[r\/([A-Za-z0-9_]+)\]/i)?.[1] ?? '';
        if (!isAllowedRedditSubreddit(urlInfo?.subreddit || prefixSub, subreddits)) {
          pageFilteredSub += 1;
          continue;
        }
      }
      if (tracker.existingIds?.has(entry.external_id)) {
        tracker.skippedInRun.add(entry.external_id);
        if (tracker.dedupeStats) {
          tracker.dedupeStats.skippedExisting += 1;
        }
        pageSkipped += 1;
        tracker.consecutiveExisting += 1;
        if (tracker.earlyStopEnabled && tracker.consecutiveExisting >= tracker.earlyStopDuplicates) {
          if (tracker.dedupeStats) {
            tracker.dedupeStats.stoppedEarly = true;
          }
          pageStoppedEarly = true;
          break;
        }
        continue;
      }
      tracker.consecutiveExisting = 0;
      seenIds.add(entry.external_id);
      results.push(entry);
      pageAdded += 1;
    }

    log(
      `[reddit][rss] Page ${page} (${targetDesc}): parsed ${entries.length} Atom entries, collected ${pageAdded}${pageSkipped > 0 ? `, skippedExisting ${pageSkipped}` : ''} (${results.length}/${maxItems} total)`,
      'info'
    );

    if (pageStoppedEarly) {
      log(
        `[reddit][rss] ${targetDesc}: berhenti lebih awal (sort=new) setelah bertemu ${tracker.consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${tracker.earlyStopDuplicates}).`,
        'info'
      );
      break;
    }

    if (
      !lastFullname ||
      lastFullname === after ||
      entries.length === 0 ||
      (pageAdded === 0 && pageSkipped === 0 && pageFilteredSub === 0)
    ) {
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
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  skippedInRun?: Set<string>;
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
    existingIds,
    earlyStopDuplicates,
    dedupeStats,
    skippedInRun,
    log,
  } = params;

  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();
  const tracker = createRedditDedupeTracker({
    sort,
    existingIds,
    earlyStopDuplicates,
    dedupeStats,
    skippedInRun,
  });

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
      tracker,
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
    const splitPageCap =
      !tracker.earlyStopEnabled && (tracker.existingIds?.size ?? 0) > 0 ? 4 : 2;
    const pagesPerSub = Math.max(1, Math.min(splitPageCap, maxPages));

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
          tracker,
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

interface ExtractedDomRedditItem {
  external_id: string;
  url: string;
  title: string;
  body: string;
  subreddit: string;
  attr_subreddit: string;
  score: number | null;
  posted_at: string | null;
}

async function extractOldRedditDomItems(
  page: Page,
  allowedHost: string
): Promise<{
  items: ExtractedDomRedditItem[];
  nextHref: string | null;
  looksBlocked: boolean;
  sawNetworkSecurity: boolean;
}> {
  return page.evaluate(
    (evalOpts) => {
      const items: ExtractedDomRedditItem[] = [];
      const localSeen = new Set<string>();
      const FORBIDDEN_ANCESTORS =
        'aside, nav, footer, header, .side, shreddit-ad-post, shreddit-dynamic-ad-link, shreddit-comments-page-ad, shreddit-sidebar-ad, .promoted, .promotedlink, [data-promoted="true"], [promoted], [is-promoted="true"], [data-before-content="advertisement"]';
      const AD_BADGE_RE =
        /^(?:promoted|sponsored|iklan|dipromosikan|bersponsor)(?:\s*(?:·|by|oleh)\b.*)?$/i;
      const POST_PATH_RE = /^\/r\/([A-Za-z0-9_]{2,50})\/comments\/([A-Za-z0-9]+)(?:\/|$)/i;

      // 1. old.reddit.com search results (.search-result & .search-result-link)
      const searchNodes = document.querySelectorAll('.search-result, .search-result-link');
      for (let i = 0; i < searchNodes.length; i += 1) {
        const el = searchNodes[i];
        if (
          el.closest(FORBIDDEN_ANCESTORS) ||
          el.classList.contains('promoted') ||
          el.classList.contains('promotedlink') ||
          el.getAttribute('data-promoted') === 'true' ||
          el.querySelector('.promoted-tag, .sponsored-indicator')
        ) {
          continue;
        }

        let isAdBadge = false;
        const badgeNodes = el.querySelectorAll('span, div, p.tagline, a.sponsored-tagline');
        for (let b = 0; b < badgeNodes.length; b += 1) {
          const bn = badgeNodes[b];
          if (bn.closest('.search-title, a.title, .search-result-body, .md, p.title')) {
            continue;
          }
          const bt = (bn.textContent || '').trim();
          if (bt.length >= 2 && bt.length <= 45 && AD_BADGE_RE.test(bt)) {
            isAdBadge = true;
            break;
          }
        }
        if (isAdBadge) continue;

        const titleLink = el.querySelector(
          'a.search-title, header a, a.search-link'
        ) as HTMLAnchorElement | null;
        const commentsLink = el.querySelector(
          'a.search-comments, a[href*="/comments/"]'
        ) as HTMLAnchorElement | null;

        const candidateHrefs: string[] = [];
        const cHref = commentsLink ? (commentsLink.getAttribute('href') || '').trim() : '';
        const tHref = titleLink ? (titleLink.getAttribute('href') || '').trim() : '';
        if (cHref) candidateHrefs.push(cHref);
        if (tHref && tHref !== cHref) candidateHrefs.push(tHref);

        let validHref = '';
        let urlSub = '';
        let postId = '';
        for (let h = 0; h < candidateHrefs.length; h += 1) {
          const rawHref = candidateHrefs[h];
          if (/\b(?:impressionid|ad_id|adserver)\b/i.test(rawHref)) continue;
          let pathname = '';
          if (rawHref.startsWith('/')) {
            pathname = rawHref.replace(/[?#].*$/, '');
          } else if (/^https?:\/\//i.test(rawHref)) {
            try {
              const parsed = new URL(rawHref);
              const host = parsed.hostname.toLowerCase();
              if (
                host === 'reddit.com' ||
                host.endsWith('.reddit.com') ||
                (evalOpts.allowedHost && host === evalOpts.allowedHost)
              ) {
                pathname = parsed.pathname;
              }
            } catch {
              pathname = '';
            }
          }
          const m = pathname.match(POST_PATH_RE);
          if (m) {
            validHref = rawHref;
            urlSub = m[1];
            postId = m[2];
            break;
          }
        }
        if (!validHref || !urlSub || !postId) continue;

        const fullnameAttr = (el.getAttribute('data-fullname') || '').trim();
        const externalId = /^t3_[A-Za-z0-9]+$/i.test(fullnameAttr)
          ? fullnameAttr
          : `t3_${postId}`;
        if (localSeen.has(externalId)) continue;

        const title = (titleLink ? titleLink.textContent : '')?.trim() || '';
        const bodyEl = el.querySelector(
          '.search-result-body .md, .search-expando .md, .search-result-body'
        );
        const body = (bodyEl ? bodyEl.textContent : '')?.trim() || '';
        if (!title && !body) continue;

        const subLink = el.querySelector('a.search-subreddit-link, a.subreddit');
        const attrSub =
          (subLink ? subLink.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';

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
          url: validHref,
          title,
          body,
          subreddit: urlSub,
          attr_subreddit: attrSub,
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
          el.closest(FORBIDDEN_ANCESTORS) ||
          el.classList.contains('promoted') ||
          el.classList.contains('promotedlink') ||
          el.getAttribute('data-promoted') === 'true' ||
          el.querySelector('.promoted-tag, .sponsored-indicator')
        ) {
          continue;
        }

        let isAdBadge = false;
        const badgeNodes = el.querySelectorAll('span, div, p.tagline');
        for (let b = 0; b < badgeNodes.length; b += 1) {
          const bn = badgeNodes[b];
          if (bn.closest('a.title, p.title, a.search-title, .expando, .usertext-body, .md')) {
            continue;
          }
          const bt = (bn.textContent || '').trim();
          if (bt.length >= 2 && bt.length <= 45 && AD_BADGE_RE.test(bt)) {
            isAdBadge = true;
            break;
          }
        }
        if (isAdBadge) continue;

        const titleEl = el.querySelector('a.title, p.title a, a.search-title');
        const commentsEl = el.querySelector('a.comments, a[href*="/comments/"]');
        const candidateHrefs: string[] = [];
        const dp = (el.getAttribute('data-permalink') || '').trim();
        const ch = commentsEl ? (commentsEl.getAttribute('href') || '').trim() : '';
        const th = titleEl ? (titleEl.getAttribute('href') || '').trim() : '';
        if (dp) candidateHrefs.push(dp);
        if (ch && !candidateHrefs.includes(ch)) candidateHrefs.push(ch);
        if (th && !candidateHrefs.includes(th)) candidateHrefs.push(th);

        let validHref = '';
        let urlSub = '';
        let postId = '';
        for (let h = 0; h < candidateHrefs.length; h += 1) {
          const rawHref = candidateHrefs[h];
          if (/\b(?:impressionid|ad_id|adserver)\b/i.test(rawHref)) continue;
          let pathname = '';
          if (rawHref.startsWith('/')) {
            pathname = rawHref.replace(/[?#].*$/, '');
          } else if (/^https?:\/\//i.test(rawHref)) {
            try {
              const parsed = new URL(rawHref);
              const host = parsed.hostname.toLowerCase();
              if (
                host === 'reddit.com' ||
                host.endsWith('.reddit.com') ||
                (evalOpts.allowedHost && host === evalOpts.allowedHost)
              ) {
                pathname = parsed.pathname;
              }
            } catch {
              pathname = '';
            }
          }
          const m = pathname.match(POST_PATH_RE);
          if (m) {
            validHref = rawHref;
            urlSub = m[1];
            postId = m[2];
            break;
          }
        }
        if (!validHref || !urlSub || !postId) continue;

        const fullnameAttr = (el.getAttribute('data-fullname') || '').trim();
        const domIdMatch = (el.getAttribute('id') || '').match(/thing_(t3_[A-Za-z0-9]+)/i);
        const classMatch = (el.className || '').match(/\bid-(t3_[A-Za-z0-9]+)\b/i);
        const externalId = /^t3_[A-Za-z0-9]+$/i.test(fullnameAttr)
          ? fullnameAttr
          : domIdMatch
            ? domIdMatch[1]
            : classMatch
              ? classMatch[1]
              : `t3_${postId}`;
        if (localSeen.has(externalId)) continue;

        const title = (titleEl ? titleEl.textContent : '')?.trim() || '';
        const bodyEl = el.querySelector('.expando .md, .usertext-body .md');
        const body = (bodyEl ? bodyEl.textContent : '')?.trim() || '';
        if (!title && !body) continue;

        const subLink = el.querySelector('a.subreddit');
        const subLinkText =
          (subLink ? subLink.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';
        const attrSub = (el.getAttribute('data-subreddit') || subLinkText || '').trim();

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
          url: validHref,
          title,
          body,
          subreddit: urlSub,
          attr_subreddit: attrSub,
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
    },
    { allowedHost }
  );
}

async function extractModernRedditDomItems(
  page: Page,
  allowedHost: string
): Promise<{
  items: ExtractedDomRedditItem[];
  looksBlocked: boolean;
  sawNetworkSecurity: boolean;
  isEmptyState: boolean;
}> {
  return page.evaluate(
    (evalOpts) => {
      const items: ExtractedDomRedditItem[] = [];
      const localSeen = new Set<string>();
      const FORBIDDEN_ANCESTORS =
        'aside, nav, footer, shreddit-ad-post, shreddit-dynamic-ad-link, shreddit-comments-page-ad, shreddit-sidebar-ad, [data-testid="ad-post"], [data-testid="promoted-post"], [data-testid*="ad-container"], [data-before-content="advertisement"], .promoted, .promotedlink, [data-promoted="true"], [promoted], [is-promoted="true"], [post-type="promoted"], [id*="right-sidebar"], [data-testid="frontpage-sidebar"], [data-testid="subreddit-sidebar"]';
      const AD_ATTR_RE = /promoted|advertisement|ad-post|ad_post|sponsored/i;
      const AD_BADGE_RE =
        /^(?:promoted|sponsored|iklan|dipromosikan|bersponsor)(?:\s*(?:·|by|oleh)\b.*)?$/i;
      const POST_PATH_RE = /^\/r\/([A-Za-z0-9_]{2,50})\/comments\/([A-Za-z0-9]+)(?:\/|$)/i;
      const META_LINE_RE =
        /^\d+[.,\d]*\s*(?:rb|k|m|jt)?\s*(?:pemain bulanan|anggota|members|online|monthly players|comments?|komentar|votes?|upvotes?|suara)$/i;

      // 1. shreddit-post elements
      const shredditPosts = document.querySelectorAll('shreddit-post');
      for (let i = 0; i < shredditPosts.length; i += 1) {
        const el = shredditPosts[i];
        if (el.closest(FORBIDDEN_ANCESTORS) || el.closest('header')) continue;
        if (
          el.hasAttribute('promoted') ||
          el.getAttribute('is-promoted') === 'true' ||
          el.getAttribute('data-promoted') === 'true' ||
          AD_ATTR_RE.test(el.className || '') ||
          AD_ATTR_RE.test(el.getAttribute('post-type') || '') ||
          AD_ATTR_RE.test(el.getAttribute('data-testid') || '') ||
          AD_ATTR_RE.test(el.getAttribute('data-before-content') || '')
        ) {
          continue;
        }

        let isAdBadge = false;
        const badgeNodes = el.querySelectorAll('span, div, faceplate-tracker, shreddit-status-icons');
        for (let b = 0; b < badgeNodes.length; b += 1) {
          const bn = badgeNodes[b];
          if (
            bn.closest(
              '[data-testid="post-title"], [data-testid="post-title-text"], [data-testid="search-post-body"], [slot="title"], [slot="text-body"], [data-click-id="text"], h1, h2, h3, p'
            )
          ) {
            continue;
          }
          const bt = (bn.textContent || '').trim();
          if (bt.length >= 2 && bt.length <= 45 && AD_BADGE_RE.test(bt)) {
            isAdBadge = true;
            break;
          }
        }
        if (isAdBadge) continue;

        const titleAnchor = el.querySelector(
          'a[slot="title"], a[data-testid="post-title"], a[href*="/comments/"]'
        ) as HTMLAnchorElement | null;
        const candidateHrefs: string[] = [];
        const pAttr = (el.getAttribute('permalink') || '').trim();
        const chAttr = (el.getAttribute('content-href') || '').trim();
        const taHref = titleAnchor ? (titleAnchor.getAttribute('href') || '').trim() : '';
        if (pAttr) candidateHrefs.push(pAttr);
        if (chAttr && !candidateHrefs.includes(chAttr)) candidateHrefs.push(chAttr);
        if (taHref && !candidateHrefs.includes(taHref)) candidateHrefs.push(taHref);

        let validHref = '';
        let urlSub = '';
        let postId = '';
        for (let h = 0; h < candidateHrefs.length; h += 1) {
          const rawHref = candidateHrefs[h];
          if (/\b(?:impressionid|ad_id|adserver)\b/i.test(rawHref)) continue;
          let pathname = '';
          if (rawHref.startsWith('/')) {
            pathname = rawHref.replace(/[?#].*$/, '');
          } else if (/^https?:\/\//i.test(rawHref)) {
            try {
              const parsed = new URL(rawHref);
              const host = parsed.hostname.toLowerCase();
              if (
                host === 'reddit.com' ||
                host.endsWith('.reddit.com') ||
                (evalOpts.allowedHost && host === evalOpts.allowedHost)
              ) {
                pathname = parsed.pathname;
              }
            } catch {
              pathname = '';
            }
          }
          const m = pathname.match(POST_PATH_RE);
          if (m) {
            validHref = rawHref;
            urlSub = m[1];
            postId = m[2];
            break;
          }
        }
        if (!validHref || !urlSub || !postId) continue;

        const rawId = (el.getAttribute('id') || '').trim();
        const externalId = /^t3_[A-Za-z0-9]+$/i.test(rawId) ? rawId : `t3_${postId}`;
        if (localSeen.has(externalId)) continue;

        const titleEl = el.querySelector(
          '[slot="title"], [data-testid="post-title-text"], [data-testid="post-title"], h1, h2, h3, a[id^="post-title"]'
        ) as HTMLElement | null;
        const title =
          (el.getAttribute('post-title') || '').trim() ||
          (titleEl ? titleEl.innerText || titleEl.textContent || '' : '').trim();
        const bodySlot = el.querySelector(
          '[slot="text-body"], [data-click-id="text"], [data-testid="search-post-body"]'
        ) as HTMLElement | null;
        const body = (bodySlot ? bodySlot.innerText || bodySlot.textContent || '' : '').trim();
        if (!title && !body) continue;

        const attrSub = (
          el.getAttribute('subreddit-prefixed-name') ||
          el.getAttribute('subreddit-name') ||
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
          url: validHref,
          title,
          body,
          subreddit: urlSub,
          attr_subreddit: attrSub,
          score,
          posted_at: postedAt,
        });
      }

      // 2. Modern search result cards & links a[href*="/comments/"]
      const anchors = document.querySelectorAll('a[href*="/comments/"]');
      for (let i = 0; i < anchors.length; i += 1) {
        const anchor = anchors[i] as HTMLAnchorElement;
        if (anchor.closest(FORBIDDEN_ANCESTORS)) continue;

        const href = (anchor.getAttribute('href') || '').trim();
        if (!href || /\b(?:impressionid|ad_id|adserver)\b/i.test(href)) continue;

        let pathname = '';
        if (href.startsWith('/')) {
          pathname = href.replace(/[?#].*$/, '');
        } else if (/^https?:\/\//i.test(href)) {
          try {
            const parsed = new URL(href);
            const host = parsed.hostname.toLowerCase();
            if (
              host === 'reddit.com' ||
              host.endsWith('.reddit.com') ||
              (evalOpts.allowedHost && host === evalOpts.allowedHost)
            ) {
              pathname = parsed.pathname;
            }
          } catch {
            pathname = '';
          }
        }
        const pathMatch = pathname.match(POST_PATH_RE);
        if (!pathMatch) continue;

        const urlSub = pathMatch[1];
        const postId = pathMatch[2];
        const externalId = `t3_${postId}`;
        if (localSeen.has(externalId)) continue;

        let container = (anchor.closest(
          '[data-testid="search-post-with-content-preview"], [data-testid="search-post-unit"], [data-testid="search-sdui-post"], shreddit-post, article, [data-testid="post-container"]'
        ) || anchor.closest('search-telemetry-tracker')) as HTMLElement | null;

        if (container && container.tagName.toLowerCase() === 'search-telemetry-tracker') {
          const outerCard = container.closest(
            '[data-testid="search-post-with-content-preview"], [data-testid="search-post-unit"], [data-testid="search-sdui-post"], shreddit-post, article, [data-testid="post-container"]'
          ) as HTMLElement | null;
          if (outerCard) {
            container = outerCard;
          }
        }

        if (!container) {
          let cur: HTMLElement | null = anchor.parentElement;
          for (let depth = 0; depth < 4 && cur; depth += 1) {
            const tag = cur.tagName.toUpperCase();
            if (
              tag === 'MAIN' ||
              tag === 'BODY' ||
              tag === 'HTML' ||
              tag === 'ASIDE' ||
              tag === 'NAV' ||
              tag === 'HEADER' ||
              tag === 'FOOTER'
            ) {
              break;
            }
            const innerPostLinks = cur.querySelectorAll('a[href*="/comments/"]');
            let hasOtherPost = false;
            for (let k = 0; k < innerPostLinks.length; k += 1) {
              const innerHref = innerPostLinks[k].getAttribute('href') || '';
              const im = innerHref.match(/\/comments\/([A-Za-z0-9]+)/i);
              if (im && im[1].toLowerCase() !== postId.toLowerCase()) {
                hasOtherPost = true;
                break;
              }
            }
            if (hasOtherPost) break;

            const innerSubLinks = cur.querySelectorAll('a[href*="/r/"]');
            let hasForeignSubLink = false;
            for (let k = 0; k < innerSubLinks.length; k += 1) {
              const sHref = (innerSubLinks[k].getAttribute('href') || '').replace(/[?#].*$/, '');
              const sm = sHref.match(/^\/r\/([A-Za-z0-9_]{2,50})\/?$/i);
              if (sm && sm[1].toLowerCase() !== urlSub.toLowerCase()) {
                hasForeignSubLink = true;
                break;
              }
            }
            if (hasForeignSubLink) break;

            container = cur;
            cur = cur.parentElement;
          }
        }

        if (container) {
          if (container.closest(FORBIDDEN_ANCESTORS) || container.closest('header')) continue;
        } else if (anchor.closest('header')) {
          continue;
        }

        const checkEl = container || anchor;
        if (
          checkEl.hasAttribute('promoted') ||
          checkEl.getAttribute('is-promoted') === 'true' ||
          checkEl.getAttribute('data-promoted') === 'true' ||
          AD_ATTR_RE.test(checkEl.className || '') ||
          AD_ATTR_RE.test(checkEl.getAttribute('post-type') || '') ||
          AD_ATTR_RE.test(checkEl.getAttribute('data-testid') || '') ||
          AD_ATTR_RE.test(checkEl.getAttribute('data-before-content') || '') ||
          AD_ATTR_RE.test(anchor.className || '') ||
          AD_ATTR_RE.test(anchor.getAttribute('data-testid') || '')
        ) {
          continue;
        }

        if (container) {
          let isAdBadge = false;
          const badgeNodes = container.querySelectorAll(
            'span, div, faceplate-tracker, shreddit-status-icons'
          );
          for (let b = 0; b < badgeNodes.length; b += 1) {
            const bn = badgeNodes[b];
            if (
              bn.closest(
                '[data-testid="post-title"], [data-testid="post-title-text"], [data-testid="search-post-body"], [slot="title"], [slot="text-body"], [data-click-id="text"], h1, h2, h3, p'
              )
            ) {
              continue;
            }
            const bt = (bn.textContent || '').trim();
            if (bt.length >= 2 && bt.length <= 45 && AD_BADGE_RE.test(bt)) {
              isAdBadge = true;
              break;
            }
          }
          if (isAdBadge) continue;
        }

        let title = '';
        if (container) {
          const titleNode = container.querySelector(
            '[data-testid="post-title-text"], [data-testid="post-title"], [slot="title"], h1, h2, h3'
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
            const aHref = aEl.getAttribute('href') || '';
            const am = aHref.match(/\/comments\/([A-Za-z0-9]+)/i);
            if (am && am[1].toLowerCase() !== postId.toLowerCase()) continue;
            const t = (aEl.innerText || aEl.textContent || '').trim();
            if (!t) continue;
            if (META_LINE_RE.test(t)) continue;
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
            if (META_LINE_RE.test(bt)) continue;
            if (/^r\/[A-Za-z0-9_]+$/i.test(bt)) continue;
            if (!bodyParts.includes(bt)) {
              bodyParts.push(bt);
            }
          }
          body = bodyParts.join('\n').trim();
        }

        if (!title && !body) continue;

        const subNode = container
          ? container.querySelector('[data-testid="subreddit-name"]')
          : null;
        const attrSub =
          (subNode ? subNode.textContent : '')?.trim().replace(/^\/?r\//i, '') || '';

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
          subreddit: urlSub,
          attr_subreddit: attrSub,
          score: null,
          posted_at: postedAt,
        });
      }

      const mainEl = document.querySelector('main') || document.body;
      const mainText = (mainEl ? mainEl.innerText : '').slice(0, 2000);
      const pageText = (document.body ? document.body.innerText : '').slice(0, 1000);
      const sawNetworkSecurity = /blocked by network security/i.test(pageText);
      const looksBlocked =
        sawNetworkSecurity ||
        /whoa there, pardner|you've been blocked|prove your humanity/i.test(pageText);
      const hasEmptySelector = Boolean(
        document.querySelector(
          '[data-testid="search-empty-state"], [data-testid="empty-state"], faceplate-empty-state, [data-testid="no-results"]'
        )
      );
      const isEmptyState =
        items.length === 0 &&
        (hasEmptySelector ||
          /couldn't find any results|there are no posts|no results for|tidak dapat menemukan hasil|tidak ada hasil/i.test(
            mainText
          ));

      return { items, looksBlocked, sawNetworkSecurity, isEmptyState };
    },
    { allowedHost }
  );
}

function appendValidatedDomItems(params: {
  extractedItems: ExtractedDomRedditItem[];
  results: NormalizedRawPost[];
  seenIds: Set<string>;
  maxItems: number;
  targetSubreddits: string[];
  allowedHosts: string[];
  tracker?: RedditDedupeTracker;
}): {
  added: number;
  skippedExisting: number;
  stoppedEarly: boolean;
  rejectedForeignSub: number;
} {
  const {
    extractedItems,
    results,
    seenIds,
    maxItems,
    targetSubreddits,
    allowedHosts,
    tracker,
  } = params;
  let added = 0;
  let skippedExisting = 0;
  let stoppedEarly = false;
  let rejectedForeignSub = 0;

  for (const item of extractedItems) {
    if (results.length >= maxItems) break;
    if (seenIds.has(item.external_id) || tracker?.skippedInRun.has(item.external_id)) continue;

    const urlInfo = extractSubredditAndPostIdFromUrl(item.url, allowedHosts);
    if (!urlInfo) continue;

    const canonicalSub = urlInfo.subreddit;
    if (targetSubreddits.length > 0) {
      if (
        !isAllowedRedditSubreddit(canonicalSub, targetSubreddits) ||
        (item.attr_subreddit && !isAllowedRedditSubreddit(item.attr_subreddit, targetSubreddits))
      ) {
        rejectedForeignSub += 1;
        continue;
      }
    }

    const title = cleanBodyText(item.title);
    const body = cleanBodyText(item.body);
    if (!title && !body) continue;

    if (tracker?.existingIds?.has(item.external_id)) {
      tracker.skippedInRun.add(item.external_id);
      if (tracker.dedupeStats) {
        tracker.dedupeStats.skippedExisting += 1;
      }
      skippedExisting += 1;
      tracker.consecutiveExisting += 1;
      if (tracker.earlyStopEnabled && tracker.consecutiveExisting >= tracker.earlyStopDuplicates) {
        if (tracker.dedupeStats) {
          tracker.dedupeStats.stoppedEarly = true;
        }
        stoppedEarly = true;
        break;
      }
      continue;
    }

    if (tracker) {
      tracker.consecutiveExisting = 0;
    }

    const subredditPrefix = canonicalSub ? `[r/${canonicalSub}] ` : '';
    const combined = title && body ? `${title}\n\n${body}` : title || body;
    const content = `${subredditPrefix}${combined}`.slice(0, 10000);
    const postUrl =
      normalizeRedditUrl(item.url) ||
      `https://www.reddit.com/r/${canonicalSub}/comments/${urlInfo.postId}/`;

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
    added += 1;
  }

  return { added, skippedExisting, stoppedEarly, rejectedForeignSub };
}

export async function scrapeRedditViaPlaywright(params: {
  subreddits: string[];
  searchQuery: string;
  sort: RedditSort;
  timeFilter: RedditTimeFilter;
  pageLimit: number;
  maxPages: number;
  maxItems: number;
  baseUrl: string;
  targetDesc: string;
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  skippedInRun?: Set<string>;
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
    existingIds,
    earlyStopDuplicates,
    dedupeStats,
    skippedInRun,
    log,
  } = params;

  const tracker = createRedditDedupeTracker({
    sort,
    existingIds,
    earlyStopDuplicates,
    dedupeStats,
    skippedInRun,
  });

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

        const mainPage = context.pages()[0] ?? (await context.newPage());
        let oldRedditPage: Page | null = null;
        const results: NormalizedRawPost[] = [];
        const seenIds = new Set<string>();
        const realHost = isRealRedditBaseUrl(baseUrl);
        const homeOrigin = realHost ? 'https://www.reddit.com' : baseUrl.replace(/\/+$/, '');
        const homeUrl = `${homeOrigin}/`;
        const allowedHost = realHost ? '' : new URL(homeOrigin).hostname.toLowerCase();
        const allowedHosts = allowedHost ? [allowedHost] : [];
        const profileInitialized = getSocialProfileStatus('reddit').initialized;

        let blockedCount = 0;
        let sawNetworkSecurityBlock = false;
        let anyUnblockedEndpointSucceeded = false;

        // Warm up homepage once per run so origin & session cookies are active for same-origin fetch
        log(
          `[reddit][playwright] Membuka halaman utama ${homeUrl} untuk mengaktifkan origin & cookie sesi...`,
          'info'
        );
        try {
          await withNetworkRetry(
            () =>
              mainPage.goto(homeUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 35_000,
              }),
            {
              label: 'reddit-pw-warmup',
              maxRetries: 1,
              baseDelayMs: 1_500,
              onRetry: (attempt, maxRetries, delayMs, err) => {
                const msg = err instanceof Error ? err.message : String(err);
                log(
                  `[reddit][playwright] Navigasi warmup ${homeUrl} gagal sementara (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${(
                    delayMs / 1000
                  ).toFixed(1)}s...`,
                  'warn'
                );
              },
            }
          );
          const warmupPreview = await mainPage
            .evaluate(() => (document.body ? document.body.innerText : '').slice(0, 1000))
            .catch(() => '');
          if (/blocked by network security/i.test(warmupPreview)) {
            sawNetworkSecurityBlock = true;
          }
        } catch (warmupErr) {
          const msg = warmupErr instanceof Error ? warmupErr.message : String(warmupErr);
          log(`[reddit][playwright] Peringatan saat membuka halaman utama ${homeUrl}: ${msg}`, 'warn');
        }

        // Split multi-subreddit targets one-by-one so modern www.reddit.com & .json never rely on sub1+sub2
        const targets =
          subreddits.length > 0
            ? subreddits.map((sub) => ({ subs: [sub], desc: `r/${sub}` }))
            : [{ subs: [] as string[], desc: 'global' }];
        const perTargetCap =
          !tracker.earlyStopEnabled && (tracker.existingIds?.size ?? 0) > 0 ? 5 : 3;
        const pagesPerTarget =
          targets.length > 1 ? Math.max(1, Math.min(perTargetCap, maxPages)) : maxPages;

        for (let tIdx = 0; tIdx < targets.length; tIdx += 1) {
          if (results.length >= maxItems) break;
          const target = targets[tIdx];

          if (tIdx > 0) {
            log(
              `[reddit][playwright] Menunggu ${REDDIT_SUBREDDIT_DELAY_MS}ms sebelum lanjut ke ${target.desc}...`,
              'info'
            );
            await sleep(REDDIT_SUBREDDIT_DELAY_MS);
          }

          tracker.consecutiveExisting = 0;
          const beforeTargetCount = results.length;
          let targetJsonValid = false;
          let targetJsonReceived = 0;
          let targetOldBlocked = false;
          let targetUnblocked = false;
          let targetSawExistingOrStopped = false;

          // Ensure mainPage is still on homeOrigin before same-origin fetch
          if (!mainPage.url().startsWith(homeOrigin)) {
            await withNetworkRetry(
              () => mainPage.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 35_000 }),
              {
                label: 'reddit-pw-rehome',
                maxRetries: 1,
                baseDelayMs: 1_500,
                onRetry: (attempt, maxRetries, delayMs, err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  log(
                    `[reddit][playwright] Re-home ${homeUrl} gagal sementara (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${(
                      delayMs / 1000
                    ).toFixed(1)}s...`,
                    'warn'
                  );
                },
              }
            ).catch(() => {});
          }

          // Strategy A: Same-origin fetch to .json inside Chromium
          let after: string | undefined;
          for (let pageNum = 1; pageNum <= pagesPerTarget; pageNum += 1) {
            if (results.length >= maxItems) break;
            if (pageNum > 1) {
              await sleep(REDDIT_PAGE_DELAY_MS);
            }

            const jsonUrl = buildRedditUrl({
              subreddits: target.subs,
              searchQuery,
              sort,
              timeFilter,
              pageLimit,
              after,
              baseUrl: homeOrigin,
              format: 'json',
            });

            const fetchRes = await mainPage.evaluate(async (urlToFetch: string) => {
              try {
                const res = await fetch(urlToFetch, {
                  method: 'GET',
                  credentials: 'include',
                  headers: {
                    Accept: 'application/json',
                  },
                });
                const bodyText = await res.text();
                return {
                  status: res.status,
                  ok: res.ok,
                  bodyText,
                  fetchError: null as string | null,
                };
              } catch (err) {
                return {
                  status: 0,
                  ok: false,
                  bodyText: '',
                  fetchError: err instanceof Error ? err.message : String(err),
                };
              }
            }, jsonUrl);

            if (/blocked by network security/i.test(fetchRes.bodyText)) {
              sawNetworkSecurityBlock = true;
            }
            if (
              fetchRes.status === 403 ||
              /whoa there, pardner|you've been blocked|prove your humanity|blocked by network security/i.test(
                fetchRes.bodyText
              )
            ) {
              blockedCount += 1;
            }

            let parsedPayload: RedditListingResponse | null = null;
            let validJson = false;
            const trimmedBody = fetchRes.bodyText.trim();
            if (trimmedBody.startsWith('{')) {
              try {
                const parsed = JSON.parse(trimmedBody) as RedditListingResponse;
                if (parsed && typeof parsed === 'object' && Array.isArray(parsed.data?.children)) {
                  parsedPayload = parsed;
                  validJson = true;
                }
              } catch {
                parsedPayload = null;
              }
            }

            if (fetchRes.status === 200 && validJson && parsedPayload) {
              anyUnblockedEndpointSucceeded = true;
              targetUnblocked = true;
              targetJsonValid = true;
              const summary = collectListingPosts(
                parsedPayload,
                results,
                seenIds,
                maxItems,
                subreddits,
                tracker
              );
              targetJsonReceived += summary.receivedCount;
              if (summary.skippedExistingCount > 0 || summary.stoppedEarly) {
                targetSawExistingOrStopped = true;
              }

              log(
                `[reddit][playwright][json] ${target.desc} (hal ${pageNum}): status=${fetchRes.status}, validJson=true, children=${summary.receivedCount}, collected=${summary.matchedCount}${summary.skippedExistingCount > 0 ? `, skippedExisting=${summary.skippedExistingCount}` : ''}${summary.filteredOutSubredditCount > 0 ? `, rejectedForeignSub=${summary.filteredOutSubredditCount}` : ''} (${results.length}/${maxItems} total)`,
                'info'
              );

              if (summary.stoppedEarly) {
                log(
                  `[reddit][playwright][json] ${target.desc}: berhenti lebih awal (sort=new) setelah bertemu ${tracker.consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${tracker.earlyStopDuplicates}).`,
                  'info'
                );
                break;
              }

              if (!summary.after || summary.after === after || summary.receivedCount === 0) break;
              after = summary.after;
            } else {
              log(
                `[reddit][playwright][json] ${target.desc} (hal ${pageNum}): status=${fetchRes.status}${fetchRes.status === 403 ? ' (ditolak 403)' : ''}, validJson=${validJson}, children=0${fetchRes.fetchError ? `, error=${fetchRes.fetchError}` : ''}`,
                'warn'
              );
              break;
            }
          }

          if (targetJsonValid && targetJsonReceived > 0) {
            continue;
          }

          // Strategy B: Fallback to old.reddit.com HTML on a separate tab (only if .json failed/non-JSON)
          if (!targetJsonValid && results.length < maxItems) {
            oldRedditPage = oldRedditPage ?? (await context.newPage());
            let nextHtmlUrl: string | null = buildOldRedditHtmlUrl({
              subreddits: target.subs,
              searchQuery,
              sort,
              timeFilter,
              baseUrl,
            });

            for (let pageNum = 1; pageNum <= pagesPerTarget && nextHtmlUrl; pageNum += 1) {
              if (results.length >= maxItems) break;
              if (pageNum > 1) {
                await sleep(REDDIT_PAGE_DELAY_MS);
              }

              log(
                `[reddit][playwright] Membuka old.reddit.com HTML (hal ${pageNum}): ${target.desc}`,
                'info'
              );
              const navRes = await withNetworkRetry(
                () =>
                  oldRedditPage!.goto(nextHtmlUrl!, {
                    waitUntil: 'domcontentloaded',
                    timeout: 35_000,
                  }),
                {
                  label: `reddit-pw-old:${target.desc}:p${pageNum}`,
                  maxRetries: 2,
                  baseDelayMs: 1_500,
                  onRetry: (attempt, maxRetries, delayMs, err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    log(
                      `[reddit][playwright] Navigasi old.reddit.com (${target.desc}, hal ${pageNum}) gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${(
                        delayMs / 1000
                      ).toFixed(1)}s...`,
                      'warn'
                    );
                  },
                }
              );
              const navStatus = navRes?.status() ?? 0;
              if (navStatus === 403) {
                const bodyPreview = await oldRedditPage
                  .evaluate(() => (document.body ? document.body.innerText : '').slice(0, 1000))
                  .catch(() => '');
                if (/blocked by network security/i.test(bodyPreview)) {
                  sawNetworkSecurityBlock = true;
                }
                targetOldBlocked = true;
                blockedCount += 1;
                break;
              }

              const extracted = await extractOldRedditDomItems(oldRedditPage, allowedHost);
              if (extracted.sawNetworkSecurity) {
                sawNetworkSecurityBlock = true;
              }
              if (extracted.looksBlocked && extracted.items.length === 0) {
                targetOldBlocked = true;
                blockedCount += 1;
                break;
              }

              anyUnblockedEndpointSucceeded = true;
              targetUnblocked = true;
              const appended = appendValidatedDomItems({
                extractedItems: extracted.items,
                results,
                seenIds,
                maxItems,
                targetSubreddits: subreddits,
                allowedHosts,
                tracker,
              });
              if (appended.skippedExisting > 0 || appended.stoppedEarly) {
                targetSawExistingOrStopped = true;
              }

              log(
                `[reddit][playwright] old.reddit.com HTML (${target.desc}, hal ${pageNum}): found ${extracted.items.length}, collected ${appended.added}${appended.skippedExisting > 0 ? `, skippedExisting=${appended.skippedExisting}` : ''}${appended.rejectedForeignSub > 0 ? `, rejectedForeignSub=${appended.rejectedForeignSub}` : ''} (${results.length}/${maxItems} total)`,
                'info'
              );

              if (appended.stoppedEarly) {
                log(
                  `[reddit][playwright] old.reddit.com HTML (${target.desc}): berhenti lebih awal (sort=new) setelah bertemu ${tracker.consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${tracker.earlyStopDuplicates}).`,
                  'info'
                );
                break;
              }

              if (
                !extracted.nextHref ||
                extracted.nextHref === nextHtmlUrl ||
                extracted.items.length === 0 ||
                (appended.added === 0 &&
                  appended.skippedExisting === 0 &&
                  appended.rejectedForeignSub === 0)
              ) {
                break;
              }
              nextHtmlUrl = extracted.nextHref;
            }
          }

          // Strategy C: Fallback to www.reddit.com HTML (type=posts) on mainPage (preserves homeOrigin!)
          if (
            !targetSawExistingOrStopped &&
            results.length === beforeTargetCount &&
            results.length < maxItems &&
            (!targetOldBlocked || profileInitialized || !realHost)
          ) {
            const modernUrl = buildModernRedditHtmlUrl({
              subreddits: target.subs,
              searchQuery,
              sort,
              timeFilter,
              baseUrl,
            });
            log(
              `[reddit][playwright] Membuka www.reddit.com HTML (type=posts) untuk ${target.desc}...`,
              'info'
            );

            const navRes = await withNetworkRetry(
              () =>
                mainPage.goto(modernUrl, {
                  waitUntil: 'domcontentloaded',
                  timeout: 35_000,
                }),
              {
                label: `reddit-pw-modern:${target.desc}`,
                maxRetries: 2,
                baseDelayMs: 1_500,
                onRetry: (attempt, maxRetries, delayMs, err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  log(
                    `[reddit][playwright] Navigasi www.reddit.com (${target.desc}) gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${(
                      delayMs / 1000
                    ).toFixed(1)}s...`,
                    'warn'
                  );
                },
              }
            );
            const navStatus = navRes?.status() ?? 0;

            if (navStatus === 403) {
              const bodyPreview = await mainPage
                .evaluate(() => (document.body ? document.body.innerText : '').slice(0, 1000))
                .catch(() => '');
              if (/blocked by network security/i.test(bodyPreview)) {
                sawNetworkSecurityBlock = true;
              }
              blockedCount += 1;
            } else {
              await mainPage
                .waitForFunction(
                  () => {
                    if (
                      document.querySelector(
                        '[data-testid="post-title"], [data-testid="post-title-text"], [data-testid="search-post-with-content-preview"], [data-testid="search-post-unit"], [data-testid="search-sdui-post"], search-telemetry-tracker, shreddit-post, [data-testid="search-empty-state"], [data-testid="empty-state"], faceplate-empty-state, [data-testid="no-results"]'
                      )
                    ) {
                      return true;
                    }
                    const mainEl = document.querySelector('main') || document.body;
                    const txt = mainEl ? mainEl.innerText || '' : '';
                    return /couldn't find any results|there are no posts|no results for|tidak dapat menemukan hasil|tidak ada hasil/i.test(
                      txt
                    );
                  },
                  undefined,
                  { timeout: 8_000 }
                )
                .catch(() => {});

              let targetModernRawFound = 0;
              let targetModernAdded = 0;
              let targetModernSkippedExisting = 0;
              let targetModernRejectedSub = 0;
              let targetModernStoppedEarly = false;

              const round0 = await extractModernRedditDomItems(mainPage, allowedHost);
              if (round0.sawNetworkSecurity) {
                sawNetworkSecurityBlock = true;
              }
              if (round0.looksBlocked && round0.items.length === 0) {
                blockedCount += 1;
              } else {
                anyUnblockedEndpointSucceeded = true;
                targetUnblocked = true;
                targetModernRawFound = round0.items.length;

                const appended0 = appendValidatedDomItems({
                  extractedItems: round0.items,
                  results,
                  seenIds,
                  maxItems,
                  targetSubreddits: subreddits,
                  allowedHosts,
                  tracker,
                });
                targetModernAdded += appended0.added;
                targetModernSkippedExisting += appended0.skippedExisting;
                targetModernRejectedSub += appended0.rejectedForeignSub;
                if (appended0.stoppedEarly) {
                  targetModernStoppedEarly = true;
                }

                if (!targetModernStoppedEarly && !round0.isEmptyState && results.length < maxItems) {
                  const maxModernScrollRounds =
                    !tracker.earlyStopEnabled && (tracker.existingIds?.size ?? 0) > 0
                      ? Math.min(10, Math.max(6, Math.ceil(maxItems / 5) + 4))
                      : Math.min(6, Math.max(2, Math.ceil(maxItems / 10)));
                  let prevFoundCount = round0.items.length;
                  let modernStagnantRounds = 0;
                  for (let scrollRound = 1; scrollRound <= maxModernScrollRounds; scrollRound += 1) {
                    if (results.length >= maxItems || targetModernStoppedEarly) break;
                    await mainPage.evaluate((jumpNearBottom: boolean) => {
                      const step = Math.max(900, Math.floor(window.innerHeight * 1.4));
                      if (jumpNearBottom) {
                        const targetY = Math.max(
                          window.scrollY + step,
                          document.documentElement.scrollHeight - window.innerHeight
                        );
                        window.scrollTo(0, targetY);
                      } else {
                        window.scrollBy(0, step);
                      }
                    }, targetModernSkippedExisting > 0);
                    await sleep(1600);

                    const scrolled = await extractModernRedditDomItems(mainPage, allowedHost);
                    if (scrolled.looksBlocked && scrolled.items.length === 0) break;

                    if (scrolled.items.length > targetModernRawFound) {
                      targetModernRawFound = scrolled.items.length;
                    }
                    const appendedScroll = appendValidatedDomItems({
                      extractedItems: scrolled.items,
                      results,
                      seenIds,
                      maxItems,
                      targetSubreddits: subreddits,
                      allowedHosts,
                      tracker,
                    });
                    targetModernAdded += appendedScroll.added;
                    targetModernSkippedExisting += appendedScroll.skippedExisting;
                    targetModernRejectedSub += appendedScroll.rejectedForeignSub;
                    if (appendedScroll.stoppedEarly) {
                      targetModernStoppedEarly = true;
                      break;
                    }

                    if (
                      appendedScroll.added > 0 ||
                      appendedScroll.skippedExisting > 0 ||
                      scrolled.items.length > prevFoundCount
                    ) {
                      modernStagnantRounds = 0;
                      if (appendedScroll.added === 0 && appendedScroll.skippedExisting > 0) {
                        log(
                          `[reddit][playwright] www.reddit.com HTML (${target.desc}) scroll #${scrollRound}: melewati ${appendedScroll.skippedExisting} post lama, lanjut scroll...`,
                          'info'
                        );
                      }
                    } else {
                      modernStagnantRounds += 1;
                    }

                    if (
                      (scrollRound === 1 && scrolled.items.length === 0 && prevFoundCount === 0) ||
                      modernStagnantRounds >= 2
                    ) {
                      break;
                    }
                    prevFoundCount = scrolled.items.length;
                  }
                }

                log(
                  `[reddit][playwright] www.reddit.com HTML (${target.desc}): found ${targetModernRawFound}, collected ${targetModernAdded}${targetModernSkippedExisting > 0 ? `, skippedExisting=${targetModernSkippedExisting}` : ''}${targetModernRejectedSub > 0 ? `, rejectedForeignSub=${targetModernRejectedSub}` : ''} (${results.length}/${maxItems} total)`,
                  'info'
                );

                if (targetModernStoppedEarly) {
                  log(
                    `[reddit][playwright] www.reddit.com HTML (${target.desc}): berhenti lebih awal (sort=new) setelah bertemu ${tracker.consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${tracker.earlyStopDuplicates}).`,
                    'info'
                  );
                }
              }
            }
          }

          if (!targetUnblocked && !targetJsonValid) {
            log(
              `[reddit][playwright] Semua jalur untuk ${target.desc} diblokir HTTP 403; menghentikan iterasi subreddit tersisa.`,
              'warn'
            );
            break;
          }
        }

        if (
          results.length === 0 &&
          !anyUnblockedEndpointSucceeded &&
          (blockedCount > 0 || sawNetworkSecurityBlock)
        ) {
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
  const results: NormalizedRawPost[] = [];
  const seenIds = new Set<string>();
  const tracker = createRedditDedupeTracker({
    sort,
    existingIds: options.existingIds,
    earlyStopDuplicates: options.earlyStopDuplicates,
    dedupeStats: options.dedupeStats,
  });
  const baseMaxPages = Math.min(10, Math.max(3, Math.ceil(maxItems / 15)));
  const maxPages =
    !tracker.earlyStopEnabled && (options.existingIds?.size ?? 0) > 0
      ? Math.min(10, Math.max(6, baseMaxPages))
      : baseMaxPages;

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
      existingIds: tracker.existingIds,
      earlyStopDuplicates: tracker.earlyStopDuplicates,
      dedupeStats: tracker.dedupeStats,
      skippedInRun: tracker.skippedInRun,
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

    let response = await fetchWithTimeout(url, userAgent, 'application/json', log);

    if (response.status === 429) {
      const retryAfterHeader = Number(response.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
        ? Math.min(15000, Math.max(3000, retryAfterHeader * 1000))
        : 5000;
      log(`[reddit] Rate limited (429). Waiting ${waitMs}ms before retrying once...`, 'warn');
      await sleep(waitMs);
      requestIndex += 1;
      response = await fetchWithTimeout(url, userAgent, 'application/json', log);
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
            existingIds: tracker.existingIds,
            earlyStopDuplicates: tracker.earlyStopDuplicates,
            dedupeStats: tracker.dedupeStats,
            skippedInRun: tracker.skippedInRun,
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
            existingIds: tracker.existingIds,
            earlyStopDuplicates: tracker.earlyStopDuplicates,
            dedupeStats: tracker.dedupeStats,
            skippedInRun: tracker.skippedInRun,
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
          existingIds: tracker.existingIds,
          earlyStopDuplicates: tracker.earlyStopDuplicates,
          dedupeStats: tracker.dedupeStats,
          skippedInRun: tracker.skippedInRun,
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
            existingIds: tracker.existingIds,
            earlyStopDuplicates: tracker.earlyStopDuplicates,
            dedupeStats: tracker.dedupeStats,
            skippedInRun: tracker.skippedInRun,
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
    const summary = collectListingPosts(payload, results, seenIds, maxItems, subreddits, tracker);

    log(
      `[reddit] Page ${page}: received ${summary.receivedCount} posts, collected ${summary.matchedCount}${summary.skippedExistingCount > 0 ? `, skippedExisting ${summary.skippedExistingCount}` : ''} (${results.length}/${maxItems} total)`,
      'info'
    );

    if (summary.stoppedEarly) {
      log(
        `[reddit] Berhenti lebih awal (sort=new) setelah bertemu ${tracker.consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${tracker.earlyStopDuplicates}).`,
        'info'
      );
      break;
    }

    if (!summary.after || summary.after === after || summary.receivedCount === 0) break;
    after = summary.after;
  }

  log(`[reddit] Finished scraping: ${results.length} post(s) collected`, 'success');
  return results;
}

class RedditTransientHttp5xxError extends Error {
  public readonly response: Response;
  public readonly status: number;

  constructor(response: Response) {
    super(`HTTP ${response.status} ${response.statusText || 'Server Error'}`);
    this.name = 'RedditTransientHttp5xxError';
    this.response = response;
    this.status = response.status;
  }
}

async function fetchWithTimeout(
  url: string,
  userAgent: string,
  accept = 'application/json',
  log?: ScrapeLogger
): Promise<Response> {
  try {
    return await withNetworkRetry(
      async () => {
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            'User-Agent': userAgent,
            Accept: accept,
          },
          signal: AbortSignal.timeout(20000),
        });

        // Retry transient 5xx only; NEVER retry 403/404/429 so fallbacks & rate-limit handling stay fast
        if (isTransientHttpStatus(res.status)) {
          throw new RedditTransientHttp5xxError(res);
        }

        return res;
      },
      {
        label: 'reddit-fetch',
        maxRetries: 2,
        baseDelayMs: 1_500,
        shouldRetry: (err) =>
          err instanceof RedditTransientHttp5xxError || isTransientNetworkError(err),
        onRetry: (attempt, maxRetries, delayMs, err) => {
          if (err instanceof RedditTransientHttp5xxError) {
            void err.response.body?.cancel().catch(() => {});
          }
          const msg = err instanceof Error ? err.message : String(err);
          log?.(
            `[reddit] Permintaan mengalami gangguan jaringan/HTTP 5xx (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${(
              delayMs / 1000
            ).toFixed(1)}s...`,
            'warn'
          );
        },
      }
    );
  } catch (err) {
    if (err instanceof RedditTransientHttp5xxError) {
      return err.response;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Network error connecting to Reddit (${msg}). Pastikan koneksi internet aktif dan reddit.com dapat diakses.`
    );
  }
}
