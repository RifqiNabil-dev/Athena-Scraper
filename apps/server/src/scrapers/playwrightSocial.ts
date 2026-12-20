import fs from 'node:fs';
import type { BrowserContext, Page, Response } from 'playwright';
import { env } from '../config/env.js';
import { getBrowserProfilePath, resolveBrowserProfilePath } from '../config/paths.js';
import { withBrowserLock } from '../services/browserLock.js';
import { withNetworkRetry } from '../utils/networkRetry.js';
import { launchStealthPersistentContext } from '../utils/playwrightLaunch.js';
import {
  DEFAULT_EARLY_STOP_DUPLICATES,
  type NormalizedRawPost,
  type ScrapeDedupeStats,
  type ScrapeLogger,
} from './types.js';

export type SocialPlatform = 'threads' | 'x';
export type SocialLoginPlatform = SocialPlatform | 'reddit';
export type ThreadsSort = 'recent' | 'top';
export type XSort = 'latest' | 'top';
export type SocialSort = ThreadsSort | XSort;
export type XTimeFilter = 'all' | 'day' | 'week' | 'month' | 'year';

export interface PlatformSearchUrlOptions {
  sort?: SocialSort;
  timeFilter?: XTimeFilter;
  now?: Date;
}

export const SOCIAL_MAX_ITEMS_CAP = 50;
export const DEFAULT_SOCIAL_MAX_ITEMS = 30;
export const SOCIAL_MIN_SCROLL_DELAY_MS = 2_000;
export const SOCIAL_MAX_SCROLL_DELAY_MS = 5_000;

export interface SocialProfileStatus {
  platform: SocialLoginPlatform;
  exists: boolean;
  initialized: boolean;
  path: string;
  loginCommand: string;
}

export interface SocialScrapeOptions {
  platform: SocialPlatform;
  keyword: string;
  sort?: SocialSort;
  timeFilter?: XTimeFilter;
  maxItems?: number;
  headless?: boolean;
  minScrollDelayMs?: number;
  maxScrollDelayMs?: number;
  maxScrollRounds?: number;
  existingIds?: ReadonlySet<string>;
  earlyStopDuplicates?: number;
  dedupeStats?: ScrapeDedupeStats;
  retryBaseDelayMs?: number;
  onLog?: ScrapeLogger;
}

export interface OpenSocialLoginOptions {
  platform: SocialLoginPlatform;
  loginUrl?: string;
  autoCloseMs?: number;
}

export function getSocialPlatformLabel(platform: SocialLoginPlatform): string {
  if (platform === 'threads') return 'Threads';
  if (platform === 'reddit') return 'Reddit';
  return 'X';
}

export function getSocialLoginCommand(platform: SocialLoginPlatform): string {
  return `npm run login:social -- --platform=${platform}`;
}

export function buildSocialLoginRequiredMessage(platform: SocialPlatform): string {
  const label = getSocialPlatformLabel(platform);
  return `Sesi ${label} belum login. Jalankan \`${getSocialLoginCommand(platform)}\` terlebih dahulu.`;
}

export class SocialNotLoggedInError extends Error {
  public readonly platform: SocialPlatform;

  constructor(platform: SocialPlatform, message?: string) {
    super(message ?? buildSocialLoginRequiredMessage(platform));
    this.name = 'SocialNotLoggedInError';
    this.platform = platform;
  }
}

export function clampSocialMaxItems(maxItems?: number): number {
  if (maxItems === undefined || !Number.isFinite(maxItems)) {
    return DEFAULT_SOCIAL_MAX_ITEMS;
  }
  const intVal = Math.trunc(maxItems);
  return Math.max(1, Math.min(SOCIAL_MAX_ITEMS_CAP, intVal));
}

export function getSocialProfileStatus(platform: SocialLoginPlatform): SocialProfileStatus {
  const profilePath = resolveBrowserProfilePath(platform);
  const exists = fs.existsSync(profilePath);
  let initialized = false;

  if (exists) {
    try {
      initialized = fs.readdirSync(profilePath).length > 0;
    } catch {
      initialized = false;
    }
  }

  return {
    platform,
    exists,
    initialized,
    path: `browser-profile/${platform}`,
    loginCommand: getSocialLoginCommand(platform),
  };
}

export function getAllSocialProfilesStatus(): Record<SocialLoginPlatform, SocialProfileStatus> {
  return {
    threads: getSocialProfileStatus('threads'),
    x: getSocialProfileStatus('x'),
    reddit: getSocialProfileStatus('reddit'),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomIntInclusive(min: number, max: number): number {
  const safeMin = Math.max(0, Math.trunc(min));
  const safeMax = Math.max(safeMin, Math.trunc(max));
  return Math.floor(Math.random() * (safeMax - safeMin + 1)) + safeMin;
}

async function launchSocialContext(
  platform: SocialLoginPlatform,
  headless: boolean
): Promise<{ context: BrowserContext; profileDir: string }> {
  const profileDir = getBrowserProfilePath(platform);
  const context = await launchStealthPersistentContext(profileDir, {
    headless,
    viewport: { width: 1280, height: 850 },
  });
  return { context, profileDir };
}

function getPlatformBaseUrl(platform: SocialPlatform): string {
  if (platform === 'threads') {
    return (process.env.THREADS_BASE_URL || 'https://www.threads.net').replace(/\/+$/, '');
  }
  return (process.env.X_BASE_URL || 'https://x.com').replace(/\/+$/, '');
}

function getPlatformLoginUrl(platform: SocialLoginPlatform, overrideUrl?: string): string {
  if (overrideUrl && overrideUrl.trim()) {
    return overrideUrl.trim();
  }
  if (platform === 'threads') {
    return process.env.THREADS_LOGIN_URL || `${getPlatformBaseUrl('threads')}/login`;
  }
  if (platform === 'reddit') {
    return process.env.REDDIT_LOGIN_URL || 'https://www.reddit.com/login';
  }
  return process.env.X_LOGIN_URL || `${getPlatformBaseUrl('x')}/i/flow/login`;
}

const X_TIME_FILTER_DAYS: Record<Exclude<XTimeFilter, 'all'>, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

function formatLocalYyyyMmDd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getPlatformSearchUrl(
  platform: SocialPlatform,
  keyword: string,
  options?: PlatformSearchUrlOptions
): string {
  const cleanKeyword = keyword.trim();
  const base = getPlatformBaseUrl(platform);

  if (platform === 'threads') {
    const effectiveSort: ThreadsSort = options?.sort === 'top' ? 'top' : 'recent';
    const encoded = encodeURIComponent(cleanKeyword);
    if (effectiveSort === 'top') {
      return `${base}/search?q=${encoded}&serp_type=default`;
    }
    return `${base}/search?q=${encoded}&serp_type=default&filter=recent`;
  }

  const effectiveSort: XSort = options?.sort === 'top' ? 'top' : 'latest';
  const timeFilter: XTimeFilter =
    options?.timeFilter === 'day' ||
    options?.timeFilter === 'week' ||
    options?.timeFilter === 'month' ||
    options?.timeFilter === 'year'
      ? options.timeFilter
      : 'all';

  let effectiveQuery = cleanKeyword;
  if (
    timeFilter !== 'all' &&
    cleanKeyword.length > 0 &&
    !/\b(?:since|until):/i.test(cleanKeyword)
  ) {
    const baseNow = options?.now ? new Date(options.now.getTime()) : new Date();
    baseNow.setDate(baseNow.getDate() - X_TIME_FILTER_DAYS[timeFilter]);
    const yyyyMmDd = formatLocalYyyyMmDd(baseNow);
    effectiveQuery = `${cleanKeyword} since:${yyyyMmDd}`;
  }

  const encoded = encodeURIComponent(effectiveQuery);
  if (effectiveSort === 'top') {
    return `${base}/search?q=${encoded}&src=typed_query`;
  }
  return `${base}/search?q=${encoded}&src=typed_query&f=live`;
}

function normalizeDate(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const dt = new Date(value.trim());
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  return null;
}

function cleanPostText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 10_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeJsonParse(rawText: string): unknown | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^for\s*\(;;\);\s*/i, '');
  if (!cleaned.startsWith('{') && !cleaned.startsWith('[')) {
    return null;
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

export function extractXPostsFromJson(payload: unknown): NormalizedRawPost[] {
  const results: NormalizedRawPost[] = [];
  const seen = new Set<string>();
  const visited = new Set<object>();

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    const obj = node as Record<string, unknown>;

    // Skip promoted ad timeline items
    if ('promotedMetadata' in obj && obj.promotedMetadata) {
      return;
    }

    // Handle TweetWithVisibilityResults wrapper by unwrapping obj.tweet
    if (obj.__typename === 'TweetWithVisibilityResults' && isRecord(obj.tweet)) {
      const unwrapped: Record<string, unknown> = {
        __typename: 'Tweet',
        ...(isRecord(obj.core) ? { core: obj.core } : {}),
        ...(typeof obj.rest_id === 'string' ? { rest_id: obj.rest_id } : {}),
        ...obj.tweet,
      };
      walk(unwrapped);
      return;
    }

    // Explicitly support tweet_results.result structure
    if (isRecord(obj.tweet_results) && isRecord(obj.tweet_results.result)) {
      walk(obj.tweet_results.result);
    }

    const legacy = isRecord(obj.legacy) ? obj.legacy : null;
    const noteTweetObj = isRecord(obj.note_tweet) ? obj.note_tweet : null;
    const isTweetLike =
      obj.__typename === 'Tweet' ||
      (typeof obj.rest_id === 'string' && (legacy !== null || noteTweetObj !== null)) ||
      (typeof obj.id_str === 'string' &&
        (typeof obj.full_text === 'string' || typeof obj.text === 'string'));

    if (isTweetLike) {
      // Skip pure retweets
      const isRetweet = Boolean(
        legacy?.retweeted_status_result ||
          obj.retweeted_status_id_str ||
          obj.retweeted_status
      );
      const noteResults =
        noteTweetObj && isRecord(noteTweetObj.note_tweet_results)
          ? noteTweetObj.note_tweet_results
          : null;
      const noteResult = noteResults && isRecord(noteResults.result) ? noteResults.result : null;

      const rawText =
        (typeof noteResult?.text === 'string' ? noteResult.text : null) ??
        (typeof legacy?.full_text === 'string' ? legacy.full_text : null) ??
        (typeof obj.full_text === 'string' ? obj.full_text : null) ??
        (typeof obj.text === 'string' ? obj.text : null) ??
        '';

      const cleanedText = cleanPostText(rawText);
      const externalId = String(
        obj.rest_id ?? legacy?.id_str ?? obj.id_str ?? obj.id ?? ''
      ).trim();

      if (
        !isRetweet &&
        externalId &&
        cleanedText &&
        !cleanedText.startsWith('RT @') &&
        !seen.has(externalId)
      ) {
        const core = isRecord(obj.core) ? obj.core : null;
        const userResults = core && isRecord(core.user_results) ? core.user_results : null;
        const rawUserResult =
          userResults && isRecord(userResults.result) ? userResults.result : null;
        const userResult =
          rawUserResult && isRecord(rawUserResult.user) ? rawUserResult.user : rawUserResult;
        const userLegacy = userResult && isRecord(userResult.legacy) ? userResult.legacy : null;
        const userCore = userResult && isRecord(userResult.core) ? userResult.core : null;
        const directUser = isRecord(obj.user) ? obj.user : null;
        const directAuthor = isRecord(obj.author) ? obj.author : null;

        const screenName = String(
          userLegacy?.screen_name ??
            userCore?.screen_name ??
            directUser?.screen_name ??
            directAuthor?.username ??
            ''
        )
          .trim()
          .replace(/^@/, '');

        const url =
          typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url)
            ? obj.url.trim()
            : screenName
              ? `https://x.com/${encodeURIComponent(screenName)}/status/${encodeURIComponent(externalId)}`
              : `https://x.com/i/web/status/${encodeURIComponent(externalId)}`;

        const rawScore = legacy?.favorite_count ?? obj.favorite_count ?? obj.like_count;
        const score =
          typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null;

        const postedAt = normalizeDate(legacy?.created_at ?? obj.created_at);

        seen.add(externalId);
        results.push({
          external_id: externalId,
          url,
          content: cleanedText,
          rating_or_score: score,
          posted_at: postedAt,
        });
      }
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') {
        walk(value);
      }
    }
  };

  walk(payload);
  return results;
}

export function extractThreadsPostsFromJson(payload: unknown): NormalizedRawPost[] {
  const results: NormalizedRawPost[] = [];
  const seen = new Set<string>();
  const visited = new Set<object>();

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    const obj = node as Record<string, unknown>;
    const code = typeof obj.code === 'string' ? obj.code.trim() : '';
    const pkRaw =
      typeof obj.pk === 'string' || typeof obj.pk === 'number'
        ? String(obj.pk).trim()
        : typeof obj.id === 'string' || typeof obj.id === 'number'
          ? String(obj.id).trim()
          : '';

    const caption = isRecord(obj.caption) ? obj.caption : null;
    const textPostAppInfo = isRecord(obj.text_post_app_info) ? obj.text_post_app_info : null;
    const textFragments =
      textPostAppInfo && isRecord(textPostAppInfo.text_fragments)
        ? textPostAppInfo.text_fragments
        : null;
    const fragmentsList = Array.isArray(textFragments?.fragments)
      ? textFragments.fragments
      : null;

    let fragmentText = '';
    if (fragmentsList) {
      fragmentText = fragmentsList
        .map((frag) => (isRecord(frag) && typeof frag.plaintext === 'string' ? frag.plaintext : ''))
        .join('');
    }

    const rawText =
      (typeof caption?.text === 'string' ? caption.text : null) ??
      (fragmentText || null) ??
      (typeof obj.text === 'string' && (code || pkRaw) ? obj.text : null) ??
      '';

    const cleanedText = cleanPostText(rawText);
    const normalizedPk = pkRaw ? pkRaw.split('_')[0] : '';
    const externalId = code || normalizedPk;

    if (externalId && cleanedText && !seen.has(externalId)) {
      const userObj = isRecord(obj.user)
        ? obj.user
        : isRecord(obj.author)
          ? obj.author
          : null;
      const username = String(userObj?.username ?? '').trim().replace(/^@/, '');

      const url =
        typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url)
          ? obj.url.trim()
          : code && username
            ? `https://www.threads.net/@${encodeURIComponent(username)}/post/${encodeURIComponent(code)}`
            : code
              ? `https://www.threads.net/t/${encodeURIComponent(code)}`
              : `https://www.threads.net/t/${encodeURIComponent(externalId)}`;

      const rawScore = obj.like_count ?? obj.likes;
      const score =
        typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null;

      const postedAt = normalizeDate(obj.taken_at ?? obj.created_at);

      seen.add(externalId);
      results.push({
        external_id: externalId,
        url,
        content: cleanedText,
        rating_or_score: score,
        posted_at: postedAt,
      });
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') {
        walk(value);
      }
    }
  };

  walk(payload);
  return results;
}

function shouldInspectNetworkResponse(platform: SocialPlatform, response: Response): boolean {
  const status = response.status();
  if (status < 200 || status >= 300) return false;

  const url = response.url();
  const contentType = (response.headers()['content-type'] || '').toLowerCase();
  const isJsonLike =
    contentType.includes('application/json') ||
    contentType.includes('text/javascript') ||
    contentType.includes('application/x-javascript');

  if (platform === 'x') {
    return (
      isJsonLike &&
      (/\/i\/api\/graphql\//i.test(url) ||
        /^https?:\/\/api\.(?:x|twitter)\.com\/graphql\//i.test(url) ||
        /\/graphql\//i.test(url) ||
        /SearchTimeline/i.test(url) ||
        /search\/adaptive/i.test(url) ||
        /\/i\/api\/2\/search\//i.test(url) ||
        /\/api\/(graphql|search)/i.test(url))
    );
  }

  return (
    isJsonLike &&
    (/\/api\/graphql/i.test(url) ||
      /\/graphql\/query/i.test(url) ||
      /\/api\/v1\//i.test(url) ||
      /\/api\/search/i.test(url))
  );
}

async function detectAuthState(
  context: BrowserContext,
  page: Page,
  platform: SocialPlatform
): Promise<'authenticated' | 'unauthenticated' | 'loading'> {
  const currentUrl = page.url();
  if (
    /\/i\/flow\/login|\/login(?:[/?#]|$)|\/account\/access|accounts\/login/i.test(
      currentUrl
    )
  ) {
    return 'unauthenticated';
  }

  let hostname = '';
  try {
    hostname = new URL(currentUrl).hostname.toLowerCase();
  } catch {
    hostname = '';
  }

  const isRealXHost = /(^|\.)(x\.com|twitter\.com)$/.test(hostname);
  const isRealThreadsHost = /(^|\.)(threads\.net|threads\.com)$/.test(hostname);

  let hasPlatformAuthCookie = false;
  if (isRealXHost || isRealThreadsHost) {
    try {
      const cookies = await context.cookies();
      if (isRealXHost) {
        hasPlatformAuthCookie = cookies.some(
          (c) => (c.name === 'auth_token' || c.name === 'twid') && Boolean(c.value)
        );
      } else if (isRealThreadsHost) {
        hasPlatformAuthCookie = cookies.some(
          (c) => (c.name === 'sessionid' || c.name === 'ds_user_id') && Boolean(c.value)
        );
      }
    } catch {
      hasPlatformAuthCookie = false;
    }
  }

  try {
    const domState = await page.evaluate((plat) => {
      const groups: Record<string, string[]> =
        plat === 'x'
          ? {
              login: [
                '[data-social-login-wall="true"]',
                'form[action*="login"]',
                '[data-testid="loginButton"]',
                'input[name="text"][autocomplete="username"]',
                'a[href="/login"]',
                'a[href="/i/flow/login"]',
              ],
              auth: [
                '[data-testid="SideNav_AccountSwitcher_Button"]',
                '[data-testid="AppTabBar_Profile_Link"]',
                '[data-testid="SideNav_NewTweet_Button"]',
              ],
              contentVisible: ['[data-testid="emptyState"]'],
            }
          : {
              login: [
                '[data-social-login-wall="true"]',
                'form[action*="login"]',
                'a[href*="/login"]',
                'button[data-testid="login-button"]',
                'input[name="username"]',
              ],
              auth: [
                'svg[aria-label="Create"]',
                'svg[aria-label="Buat"]',
                'a[href*="/activity"]',
                '[data-testid="threads-authenticated"]',
              ],
              contentVisible: ['[data-testid="search-results"]', 'main'],
            };

      const visibleFlags: Record<string, boolean> = {
        login: false,
        auth: false,
        contentVisible: false,
      };

      const groupKeys = Object.keys(groups);
      for (let g = 0; g < groupKeys.length; g += 1) {
        const key = groupKeys[g];
        const selectors = groups[key];
        let foundVisible = false;
        for (let s = 0; s < selectors.length && !foundVisible; s += 1) {
          const nodes = document.querySelectorAll(selectors[s]);
          for (let n = 0; n < nodes.length; n += 1) {
            const el = nodes[n];
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const style = window.getComputedStyle(el);
            if (style.visibility !== 'hidden' && style.display !== 'none') {
              foundVisible = true;
              break;
            }
          }
        }
        visibleFlags[key] = foundVisible;
      }

      const hasExplicitAuthAttr = Boolean(
        document.querySelector('[data-social-authenticated="true"]')
      );

      const hasContentNodes =
        plat === 'x'
          ? document.querySelectorAll(
              'article a[href*="/status/"], article[data-testid="tweet"], article[role="article"]'
            ).length > 0
          : document.querySelectorAll('a[href*="/post/"], a[href*="/t/"]').length > 0;

      return {
        hasLoginUi: visibleFlags.login,
        hasAuthUi: hasExplicitAuthAttr || visibleFlags.auth,
        hasContent: hasContentNodes || visibleFlags.contentVisible,
      };
    }, platform);

    if (domState.hasLoginUi && !domState.hasAuthUi && !hasPlatformAuthCookie) {
      return 'unauthenticated';
    }

    if (isRealThreadsHost && !hasPlatformAuthCookie && domState.hasLoginUi) {
      return 'unauthenticated';
    }

    if (domState.hasAuthUi || hasPlatformAuthCookie || domState.hasContent) {
      return 'authenticated';
    }

    return 'loading';
  } catch {
    return 'loading';
  }
}

async function waitForSocialSearchReady(
  context: BrowserContext,
  page: Page,
  platform: SocialPlatform,
  maxWaitMs = 15_000
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  let lastState: 'authenticated' | 'unauthenticated' | 'loading' = 'loading';

  while (Date.now() < deadline) {
    lastState = await detectAuthState(context, page, platform);
    if (lastState === 'unauthenticated') {
      throw new SocialNotLoggedInError(platform);
    }
    if (lastState === 'authenticated') {
      // Brief grace period for initial XHR / client-side redirect check
      await sleep(700);
      const recheck = await detectAuthState(context, page, platform);
      if (recheck === 'unauthenticated') {
        throw new SocialNotLoggedInError(platform);
      }
      return;
    }
    await sleep(400);
  }

  const finalState = await detectAuthState(context, page, platform);
  if (finalState === 'unauthenticated') {
    throw new SocialNotLoggedInError(platform);
  }
}

async function extractThreadsSsrJsonFromPage(page: Page): Promise<NormalizedRawPost[]> {
  try {
    const scripts = await page.evaluate(() => {
      const out: string[] = [];
      const nodes = document.querySelectorAll('script[type="application/json"]');
      for (let i = 0; i < nodes.length; i += 1) {
        const txt = nodes[i].textContent || '';
        if (
          txt.length > 50 &&
          (txt.includes('"caption"') || txt.includes('"text_post_app_info"'))
        ) {
          out.push(txt);
        }
      }
      return out;
    });

    const posts: NormalizedRawPost[] = [];
    for (const raw of scripts) {
      const parsed = safeJsonParse(raw);
      if (parsed) {
        posts.push(...extractThreadsPostsFromJson(parsed));
      }
    }
    return posts;
  } catch {
    return [];
  }
}

async function extractSocialPostsFromDom(
  page: Page,
  platform: SocialPlatform
): Promise<NormalizedRawPost[]> {
  if (platform === 'x') {
    return page.evaluate(() => {
      const items: Array<{
        external_id: string;
        url: string;
        content: string;
        rating_or_score: number | null;
        posted_at: string | null;
      }> = [];
      const seen = new Set<string>();
      const origin = window.location.origin;

      const articles = document.querySelectorAll('article');

      for (let aIdx = 0; aIdx < articles.length; aIdx += 1) {
        const article = articles[aIdx] as HTMLElement;
        const links = article.querySelectorAll('a[href*="/status/"]');
        if (links.length === 0) continue;

        let username = '';
        let externalId = '';
        let matchedHref = '';
        let matchedHasTime = false;

        for (let l = 0; l < links.length; l += 1) {
          const link = links[l];
          if (link.closest('article') !== article) continue;
          const href = link.getAttribute('href') || '';
          const hasTime = Boolean(link.querySelector('time'));

          const mWeb = href.match(/\/i\/(?:web\/)?status\/([0-9A-Za-z_-]+)/i);
          const mUser = !mWeb ? href.match(/\/([^/?#]+)\/status\/([0-9A-Za-z_-]+)/) : null;

          let candUser = '';
          let candId = '';
          if (mWeb) {
            candUser = '';
            candId = mWeb[1];
          } else if (mUser) {
            candUser = mUser[1].toLowerCase() === 'i' ? '' : mUser[1];
            candId = mUser[2];
          }

          if (candId) {
            if (!externalId || (hasTime && !matchedHasTime)) {
              username = candUser;
              externalId = candId;
              matchedHref = href.replace(
                /\/(?:analytics|retweets|quotes|likes|photo\/\d+|video\/\d+)(?:[/?#].*)?$/i,
                ''
              );
              matchedHasTime = hasTime;
              if (hasTime) break;
            }
          }
        }

        if (!externalId || seen.has(externalId)) continue;

        let isPromoted = Boolean(article.querySelector('[data-testid="promotedIndicator"]'));
        if (!isPromoted) {
          const metaNodes = article.querySelectorAll('span, div');
          for (let m = 0; m < metaNodes.length; m += 1) {
            const node = metaNodes[m];
            if (node.children.length > 0) continue;
            if (node.closest('article') !== article) continue;
            if (
              node.closest('[data-testid="tweetText"], [data-testid="User-Name"], [lang], a[href]')
            ) {
              continue;
            }
            const badgeText = (node.textContent || '').trim();
            if (
              badgeText === 'Ad' ||
              badgeText === 'Promoted' ||
              badgeText === 'Iklan' ||
              badgeText === 'Dipromosikan' ||
              /^Promoted by\s/i.test(badgeText) ||
              /^Dipromosikan oleh\s/i.test(badgeText)
            ) {
              isPromoted = true;
              break;
            }
          }
        }
        if (isPromoted) {
          continue;
        }

        const usernameLower = username.toLowerCase();
        const handleLower = usernameLower ? `@${usernameLower}` : '';
        let content = '';

        // Tier 1: [data-testid="tweetText"]
        const tweetTextNodes = article.querySelectorAll('[data-testid="tweetText"]');
        const tier1Els: Element[] = [];
        const tier1Parts: string[] = [];
        for (let i = 0; i < tweetTextNodes.length; i += 1) {
          const el = tweetTextNodes[i] as HTMLElement;
          if (el.closest('article') !== article) continue;
          let nested = false;
          for (let j = 0; j < tier1Els.length; j += 1) {
            if (tier1Els[j].contains(el)) {
              nested = true;
              break;
            }
          }
          if (nested) continue;
          const txt = (el.innerText || el.textContent || '').trim();
          if (txt) {
            tier1Els.push(el);
            tier1Parts.push(txt);
          }
        }
        if (tier1Parts.length > 0) {
          content = tier1Parts.join('\n').trim();
        }

        // Tier 2: div[lang] or span[lang] not part of account name/handle
        if (!content) {
          const langNodes = article.querySelectorAll('div[lang], span[lang]');
          const tier2Els: Element[] = [];
          const tier2Parts: string[] = [];
          for (let i = 0; i < langNodes.length; i += 1) {
            const el = langNodes[i] as HTMLElement;
            if (el.closest('article') !== article) continue;
            if (
              el.closest(
                '[data-testid="User-Name"], [data-testid="UserName"], [data-testid="socialContext"], [role="group"], button, time'
              )
            ) {
              continue;
            }
            const parentLink = el.closest('a[href]');
            if (parentLink) {
              const pHref = (parentLink.getAttribute('href') || '').trim();
              const pPath = pHref.split('?')[0].replace(/\/+$/, '').toLowerCase();
              const pText = (parentLink.textContent || '').trim().toLowerCase();
              if (
                parentLink.querySelector('time') ||
                (usernameLower &&
                  !pHref.includes('/status/') &&
                  (pPath === `/${usernameLower}` || pText.includes(handleLower)))
              ) {
                continue;
              }
            }
            let nested = false;
            for (let j = 0; j < tier2Els.length; j += 1) {
              if (tier2Els[j].contains(el)) {
                nested = true;
                break;
              }
            }
            if (nested) continue;
            const txt = (el.innerText || el.textContent || '').trim();
            if (!txt) continue;
            if (/^[@＠][A-Za-z0-9_]{1,30}$/.test(txt)) continue;
            const txtLower = txt.toLowerCase();
            if (usernameLower && (txtLower === usernameLower || txtLower === handleLower)) {
              continue;
            }
            tier2Els.push(el);
            tier2Parts.push(txt);
          }
          if (tier2Parts.length > 0) {
            content = tier2Parts.join('\n').trim();
          }
        }

        // Tier 3: [dir="auto"] outside header/name, time link, and action group
        if (!content) {
          const dirNodes = article.querySelectorAll('[dir="auto"]');
          const candidates: string[] = [];
          for (let i = 0; i < dirNodes.length; i += 1) {
            const el = dirNodes[i] as HTMLElement;
            if (el.closest('article') !== article) continue;
            if (el.querySelector('time, [role="group"]')) continue;
            if (
              el.closest(
                '[data-testid="User-Name"], [data-testid="UserName"], [data-testid="socialContext"], time, [role="group"], button'
              )
            ) {
              continue;
            }
            const pLink = el.closest('a[href]');
            if (pLink) {
              const pHref = (pLink.getAttribute('href') || '').trim();
              const pPath = pHref.split('?')[0].replace(/\/+$/, '').toLowerCase();
              const pLen = (pLink.textContent || '').trim().length;
              if (
                pLink.querySelector('time') ||
                (pHref.includes('/status/') && (pLen <= 25 || /\/analytics/i.test(pHref))) ||
                (usernameLower && !pHref.includes('/status/') && pPath === `/${usernameLower}`)
              ) {
                continue;
              }
            }

            // Skip display-name [dir="auto"] sitting inside a compact author header row next to @handle
            let inCompactHandleHeader = false;
            let hdr: HTMLElement | null = el.parentElement;
            for (let depth = 0; depth < 2 && hdr && hdr !== article; depth += 1) {
              const hdrTextLen = (hdr.textContent || '').trim().length;
              if (hdrTextLen < 140) {
                const hdrChildren = hdr.querySelectorAll('span, div, a');
                for (let hc = 0; hc < hdrChildren.length; hc += 1) {
                  const sib = hdrChildren[hc];
                  if (el.contains(sib) || sib.contains(el)) continue;
                  const sibTxt = (sib.textContent || '').trim();
                  if (/^@[A-Za-z0-9_]{1,30}$/.test(sibTxt)) {
                    inCompactHandleHeader = true;
                    break;
                  }
                }
              }
              if (inCompactHandleHeader) break;
              hdr = hdr.parentElement;
            }
            if (inCompactHandleHeader) continue;

            const txt = (el.innerText || el.textContent || '').trim();
            if (!txt || txt === '·' || txt === '•') continue;
            if (/^[@＠][A-Za-z0-9_]{1,30}$/.test(txt)) continue;
            if (
              /^\d+(?:[.,]\d+)?\s*[KMBkmb]?(?:\s*(?:views?|tayangan|likes?|suka|replies|balasan|reposts?|retweets?|bookmarks?))?$/i.test(
                txt
              )
            ) {
              continue;
            }
            if (
              /^\d+\s*(?:s|m|h|d|w|dtk|mnt|j|jam|hr|mgg)$/i.test(txt) ||
              /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mei|Agu|Okt|Des)\s+\d{1,2}(?:,\s*\d{4})?$/i.test(
                txt
              ) ||
              /^\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mei|Agu|Okt|Des)(?:\s+\d{4})?$/i.test(
                txt
              )
            ) {
              continue;
            }
            if (
              /^(?:Ad|Promoted|Iklan|Dipromosikan|Show more|Tampilkan lebih banyak|Translate post|Terjemahkan postingan|Pinned|Disematkan|Replying to|Membalas)$/i.test(
                txt
              )
            ) {
              continue;
            }
            const txtLower = txt.toLowerCase();
            if (usernameLower && (txtLower === usernameLower || txtLower === handleLower)) {
              continue;
            }
            candidates.push(txt);
          }

          // Deduplicate contained blocks, keeping the longer outer blocks
          const uniqueBlocks: string[] = [];
          for (let i = 0; i < candidates.length; i += 1) {
            const cand = candidates[i];
            let covered = false;
            for (let j = 0; j < candidates.length; j += 1) {
              if (i !== j && candidates[j].length > cand.length && candidates[j].includes(cand)) {
                covered = true;
                break;
              }
            }
            if (covered) continue;
            let alreadyAdded = false;
            for (let k = 0; k < uniqueBlocks.length; k += 1) {
              if (uniqueBlocks[k] === cand) {
                alreadyAdded = true;
                break;
              }
            }
            if (!alreadyAdded) {
              uniqueBlocks.push(cand);
            }
          }

          if (uniqueBlocks.length > 0) {
            content = uniqueBlocks.join('\n').trim();
          }
        }

        // Tier 4: article.innerText line-by-line fallback
        if (!content) {
          const rawLines = (article.innerText || article.textContent || '').split(/\r?\n/);
          const nonEmptyLines: string[] = [];
          for (let i = 0; i < rawLines.length; i += 1) {
            const line = rawLines[i].trim();
            if (line) nonEmptyLines.push(line);
          }

          const timeNode = article.querySelector('time');
          const timeText = timeNode ? (timeNode.textContent || '').trim() : '';
          const keptLines: string[] = [];

          for (let i = 0; i < nonEmptyLines.length; i += 1) {
            const line = nonEmptyLines[i];
            if (/^@/.test(line)) continue;
            if (line === '·' || line === '•') continue;
            if (
              /^\d+[smhdw]$/i.test(line) ||
              /^\d+\s*(?:dtk|mnt|j|jam|hr|mgg)$/i.test(line) ||
              (timeText && line === timeText && timeText.length <= 25) ||
              /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mei|Agu|Okt|Des)\s+\d{1,2}(?:,\s*\d{4})?$/i.test(
                line
              )
            ) {
              continue;
            }
            if (
              /^\d+(?:[.,]\d+)?\s*[KMBkmb]?(?:\s*(?:views?|tayangan|likes?|suka|replies|balasan|reposts?|retweets?|bookmarks?))?$/i.test(
                line
              )
            ) {
              continue;
            }
            if (
              /^(?:like|reply|repost|share|bookmark|quote|suka|balas|bagikan|ad|promoted|iklan|dipromosikan|show more|translate post)$/i.test(
                line
              )
            ) {
              continue;
            }
            if (
              i + 1 < nonEmptyLines.length &&
              /^@[A-Za-z0-9_]{1,30}$/.test(nonEmptyLines[i + 1]) &&
              line.length <= 50
            ) {
              continue;
            }
            keptLines.push(line);
          }

          if (keptLines.length > 0) {
            content = keptLines.join('\n').trim();
          }
        }

        if (!content || content.startsWith('RT @')) continue;

        const timeEl = article.querySelector('time[datetime]');
        const postedAt = timeEl?.getAttribute('datetime') || null;

        let score: number | null = null;
        const likeBtn = article.querySelector('[data-testid="like"]');
        if (likeBtn) {
          const aria = likeBtn.getAttribute('aria-label') || likeBtn.textContent || '';
          const numMatch = aria.replace(/,/g, '').match(/\b(\d+)\b/);
          if (numMatch) {
            const parsed = Number(numMatch[1]);
            if (Number.isFinite(parsed)) score = parsed;
          }
        }

        const canonicalUrl = /x\.com|twitter\.com/i.test(origin)
          ? username
            ? `https://x.com/${username}/status/${externalId}`
            : `https://x.com/i/web/status/${externalId}`
          : new URL(matchedHref, origin).toString();

        seen.add(externalId);
        items.push({
          external_id: externalId,
          url: canonicalUrl,
          content: content.slice(0, 10_000),
          rating_or_score: score,
          posted_at: postedAt,
        });
      }

      return items;
    });
  }

  // Threads DOM fallback
  return page.evaluate(() => {
    const items: Array<{
      external_id: string;
      url: string;
      content: string;
      rating_or_score: number | null;
      posted_at: string | null;
    }> = [];
    const seen = new Set<string>();
    const origin = window.location.origin;

    const anchors = Array.from(document.querySelectorAll('a[href*="/post/"], a[href*="/t/"]'));

    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') || '';
      const postMatch =
        href.match(/\/@?([^/?#]+)\/post\/([A-Za-z0-9_-]+)/) ??
        href.match(/\/t\/([A-Za-z0-9_-]+)/);
      if (!postMatch) continue;

      const username = postMatch.length === 3 ? postMatch[1] : '';
      const code = postMatch.length === 3 ? postMatch[2] : postMatch[1];
      if (!code || seen.has(code)) continue;

      // Isolate this post's container without pulling in sibling posts
      let container: HTMLElement | null = anchor.closest(
        'article, [data-pressable-container="true"], [role="article"]'
      ) as HTMLElement | null;

      if (!container) {
        let cur = anchor.parentElement;
        for (let depth = 0; depth < 8 && cur; depth += 1) {
          const otherCodes = new Set<string>();
          for (const a of Array.from(cur.querySelectorAll('a[href*="/post/"], a[href*="/t/"]'))) {
            const h = a.getAttribute('href') || '';
            const m =
              h.match(/\/@?([^/?#]+)\/post\/([A-Za-z0-9_-]+)/) ??
              h.match(/\/t\/([A-Za-z0-9_-]+)/);
            if (m) otherCodes.add(m.length === 3 ? m[2] : m[1]);
          }
          if (otherCodes.size > 1) break;
          container = cur;
          cur = cur.parentElement;
        }
      }

      if (!container) continue;

      let content = '';
      const directTextEl = container.querySelector('[data-testid="post-text"]') as HTMLElement | null;
      if (directTextEl) {
        content = (directTextEl.innerText || directTextEl.textContent || '').trim();
      } else {
        const ignoreLabels = new Set(['like', 'reply', 'repost', 'share', 'suka', 'balas', 'bagikan']);
        const candidateNodes = container.querySelectorAll('div[dir="auto"], span[dir="auto"], p');
        const textCandidates: string[] = [];
        for (let c = 0; c < candidateNodes.length; c += 1) {
          const el = candidateNodes[c];
          if (el.closest('button') || el.closest('a[href*="/post/"]')) continue;
          const txt = ((el as HTMLElement).innerText || el.textContent || '').trim();
          if (txt.length < 4) continue;
          const lower = txt.toLowerCase();
          if (ignoreLabels.has(lower)) continue;
          if (username && lower === username.toLowerCase()) continue;
          if (/^\d+[smhdw]$/.test(lower)) continue;
          textCandidates.push(txt);
        }

        const uniqueLines: string[] = [];
        for (let t = 0; t < textCandidates.length; t += 1) {
          const txt = textCandidates[t];
          let alreadyIncluded = false;
          for (let u = 0; u < uniqueLines.length; u += 1) {
            if (uniqueLines[u].includes(txt)) {
              alreadyIncluded = true;
              break;
            }
          }
          if (!alreadyIncluded) {
            uniqueLines.push(txt);
          }
        }
        content = uniqueLines.join('\n').trim();
      }

      if (!content) continue;

      const timeEl = container.querySelector('time[datetime]');
      const postedAt = timeEl?.getAttribute('datetime') || null;

      const canonicalUrl = /threads\.(net|com)/i.test(origin)
        ? username
          ? `https://www.threads.net/@${username}/post/${code}`
          : `https://www.threads.net/t/${code}`
        : new URL(href.split('?')[0], origin).toString();

      seen.add(code);
      items.push({
        external_id: code,
        url: canonicalUrl,
        content: content.slice(0, 10_000),
        rating_or_score: null,
        posted_at: postedAt,
      });
    }

    return items;
  });
}

export async function openSocialLoginSession(
  options: OpenSocialLoginOptions
): Promise<void> {
  const { platform } = options;
  const label = getSocialPlatformLabel(platform);
  const targetUrl = getPlatformLoginUrl(platform, options.loginUrl);
  const envAutoClose = Number(process.env.LOGIN_SOCIAL_AUTO_CLOSE_MS);
  const autoCloseMs =
    options.autoCloseMs ??
    (Number.isFinite(envAutoClose) && envAutoClose > 0 ? envAutoClose : undefined);

  await withBrowserLock(`social-login-${platform}`, async () => {
    const { context, profileDir } = await launchSocialContext(platform, false);
    let closed = false;
    let autoCloseTimer: NodeJS.Timeout | null = null;

    const closeContextSafely = async () => {
      if (closed) return;
      closed = true;
      if (autoCloseTimer) {
        clearTimeout(autoCloseTimer);
        autoCloseTimer = null;
      }
      try {
        await context.close();
      } catch {
        // Context may already be closed by user
      }
    };

    const onSignal = () => {
      void closeContextSafely();
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      console.log(`[login:social][${platform}] Profil browser persisten: ${profileDir}`);
      console.log(
        `[login:social][${platform}] Membuka Chromium (non-headless) ke ${targetUrl}...`
      );
      console.log(
        `[login:social][${platform}] Silakan login ke ${label} menggunakan AKUN CADANGAN sampai halaman feed/pencarian siap.`
      );
      console.log(
        `[login:social][${platform}] Setelah login selesai, TUTUP jendela browser Chromium untuk menyimpan profil sesi.`
      );

      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

      await new Promise<void>((resolve) => {
        const done = () => {
          closed = true;
          if (autoCloseTimer) {
            clearTimeout(autoCloseTimer);
            autoCloseTimer = null;
          }
          resolve();
        };

        context.on('close', done);

        const attachPageCloseWatcher = (trackedPage: Page) => {
          trackedPage.on('close', () => {
            setTimeout(() => {
              if (!closed && context.pages().length === 0) {
                void closeContextSafely().finally(done);
              }
            }, 250);
          });
        };

        for (const existingPage of context.pages()) {
          attachPageCloseWatcher(existingPage);
        }
        context.on('page', attachPageCloseWatcher);

        if (autoCloseMs && autoCloseMs > 0) {
          console.log(
            `[login:social][${platform}] Auto-close aktif (${autoCloseMs}ms) untuk verifikasi otomatis.`
          );
          autoCloseTimer = setTimeout(() => {
            void closeContextSafely().finally(done);
          }, autoCloseMs);
        }
      });

      console.log(
        `[login:social][${platform}] Sesi profil ${label} tersimpan di: ${profileDir}`
      );
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await closeContextSafely();
    }
  });
}

export async function scrapeSocial(
  options: SocialScrapeOptions
): Promise<NormalizedRawPost[]> {
  const { platform } = options;
  const label = getSocialPlatformLabel(platform);
  const log: ScrapeLogger = options.onLog ?? (() => {});
  const cleanKeyword = (options.keyword ?? '').trim();

  if (!cleanKeyword) {
    throw new Error(`Keyword pencarian wajib diisi untuk scraper ${label}.`);
  }

  const requestedMax = options.maxItems;
  const maxItems = clampSocialMaxItems(requestedMax);
  const effectiveSort: SocialSort =
    platform === 'threads'
      ? options.sort === 'top'
        ? 'top'
        : 'recent'
      : options.sort === 'top'
        ? 'top'
        : 'latest';
  const effectiveTimeFilter: XTimeFilter =
    platform === 'x' &&
    (options.timeFilter === 'day' ||
      options.timeFilter === 'week' ||
      options.timeFilter === 'month' ||
      options.timeFilter === 'year' ||
      options.timeFilter === 'all')
      ? options.timeFilter
      : 'all';
  const existingIds = options.existingIds;
  const dedupeStats = options.dedupeStats;
  const configuredEarlyStopDuplicates =
    options.earlyStopDuplicates !== undefined && Number.isFinite(options.earlyStopDuplicates)
      ? Math.max(0, Math.trunc(options.earlyStopDuplicates))
      : DEFAULT_EARLY_STOP_DUPLICATES;
  const isChronologicalSort =
    (platform === 'threads' && effectiveSort === 'recent') ||
    (platform === 'x' && effectiveSort === 'latest');
  const earlyStopDuplicates = isChronologicalSort ? configuredEarlyStopDuplicates : 0;
  const headless = options.headless ?? env.PLAYWRIGHT_HEADLESS;
  const minScrollDelayMs = Math.max(
    500,
    Math.trunc(options.minScrollDelayMs ?? SOCIAL_MIN_SCROLL_DELAY_MS)
  );
  const maxScrollDelayMs = Math.max(
    minScrollDelayMs,
    Math.trunc(options.maxScrollDelayMs ?? SOCIAL_MAX_SCROLL_DELAY_MS)
  );
  const defaultMaxScrollRounds =
    earlyStopDuplicates === 0
      ? Math.min(20, Math.max(12, Math.ceil(maxItems / 3) + 6))
      : Math.max(6, Math.ceil(maxItems / 4));
  const maxScrollRounds = Math.max(
    1,
    Math.min(20, Math.trunc(options.maxScrollRounds ?? defaultMaxScrollRounds))
  );

  if (requestedMax !== undefined && requestedMax > SOCIAL_MAX_ITEMS_CAP) {
    log(
      `[${platform}] Batas aman diterapkan: maxItems=${requestedMax} dibatasi menjadi hard-cap ${SOCIAL_MAX_ITEMS_CAP} item per run.`,
      'warn'
    );
  }

  return withBrowserLock(
    `social-${platform}`,
    async () => {
      const profileStatus = getSocialProfileStatus(platform);
      if (!profileStatus.initialized) {
        const msg = buildSocialLoginRequiredMessage(platform);
        log(`[${platform}] ${msg}`, 'error');
        throw new SocialNotLoggedInError(platform, msg);
      }

      const timeFilterSuffix =
        platform === 'x' && effectiveTimeFilter !== 'all'
          ? `, timeFilter=${effectiveTimeFilter}`
          : '';
      log(
        `[${platform}] Memulai scrape ${label} (keyword="${cleanKeyword}", sort=${effectiveSort}${timeFilterSuffix}, maxItems=${maxItems}, headless=${headless})...`,
        'info'
      );
      if (configuredEarlyStopDuplicates > 0 && !isChronologicalSort) {
        log(
          `[${platform}] Catatan: earlyStopDuplicates=${configuredEarlyStopDuplicates} dinonaktifkan karena sort=${effectiveSort} (non-kronologis); post lama tetap dilewati sambil lanjut scroll.`,
          'info'
        );
      }

      let context: BrowserContext | null = null;
      let page: Page | null = null;
      let responseHandler: ((res: Response) => void) | null = null;

      try {
        const launched = await launchSocialContext(platform, headless);
        context = launched.context;
        page = context.pages()[0] ?? (await context.newPage());

        const collected = new Map<string, NormalizedRawPost>();
        const seenExistingIds = new Set<string>();
        let consecutiveExisting = 0;
        let stoppedEarly = false;
        const networkBuffer: NormalizedRawPost[] = [];
        const pendingResponseTasks = new Set<Promise<void>>();
        let matchedJsonResponsesCount = 0;
        const matchedJsonPathnames: string[] = [];
        let networkExtractedCount = 0;
        let domFallbackCount = 0;

        responseHandler = (response: Response) => {
          if (!shouldInspectNetworkResponse(platform, response)) return;
          const task = (async () => {
            try {
              const rawBody = await response.text();
              const parsed = safeJsonParse(rawBody);
              if (!parsed) return;
              matchedJsonResponsesCount += 1;
              let pathname = '';
              try {
                pathname = new URL(response.url()).pathname;
              } catch {
                pathname = response.url().split('?')[0] ?? '';
              }
              pathname = pathname.slice(0, 140);
              if (
                pathname &&
                matchedJsonPathnames.length < 30 &&
                !matchedJsonPathnames.includes(pathname)
              ) {
                matchedJsonPathnames.push(pathname);
              }
              const extracted =
                platform === 'x'
                  ? extractXPostsFromJson(parsed)
                  : extractThreadsPostsFromJson(parsed);
              if (extracted.length > 0) {
                networkBuffer.push(...extracted);
              }
            } catch {
              // Ignore body read errors when page navigates or context closes
            }
          })();
          pendingResponseTasks.add(task);
          void task.finally(() => {
            pendingResponseTasks.delete(task);
          });
        };

        page.on('response', responseHandler);

        const searchUrl = getPlatformSearchUrl(platform, cleanKeyword, {
          sort: effectiveSort,
          timeFilter: effectiveTimeFilter,
        });
        log(`[${platform}] Membuka halaman pencarian: ${searchUrl}`, 'info');
        const activePage = page;
        await withNetworkRetry(
          () => activePage.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }),
          {
            label: `social-goto-${platform}`,
            maxRetries: 2,
            baseDelayMs: options.retryBaseDelayMs ?? 2_000,
            onRetry: (attempt, maxRetries, delayMs, err) => {
              const msg = err instanceof Error ? err.message : String(err);
              log(
                `[${platform}] Navigasi ke halaman pencarian mengalami gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${Math.round(
                  delayMs / 1000
                )}s...`,
                'warn',
                { attempt, maxRetries, delayMs }
              );
            },
          }
        );

        log(`[${platform}] Memeriksa status sesi login ${label}...`, 'info');
        await waitForSocialSearchReady(context, page, platform, 15_000);
        log(`[${platform}] Sesi login ${label} aktif. Memulai ekstraksi postingan...`, 'info');

        if (platform === 'x') {
          try {
            await page
              .locator('article a[href*="/status/"], [data-testid="emptyState"]')
              .first()
              .waitFor({ state: 'attached', timeout: 10_000 });
          } catch {
            log(
              '[x] Belum ada elemen tweet/emptyState setelah menunggu 10 detik; melanjutkan pemeriksaan...',
              'warn'
            );
          }
        }

        if (platform === 'threads') {
          const ssrPosts = await extractThreadsSsrJsonFromPage(page);
          if (ssrPosts.length > 0) {
            networkBuffer.push(...ssrPosts);
          }
        }

        const absorbNetworkPosts = (): { added: number; skipped: number } => {
          let added = 0;
          let skipped = 0;
          while (networkBuffer.length > 0 && collected.size < maxItems && !stoppedEarly) {
            const item = networkBuffer.shift();
            if (!item || collected.has(item.external_id)) continue;
            if (existingIds?.has(item.external_id)) {
              if (!seenExistingIds.has(item.external_id)) {
                seenExistingIds.add(item.external_id);
                if (dedupeStats) {
                  dedupeStats.skippedExisting += 1;
                }
                skipped += 1;
                consecutiveExisting += 1;
                if (earlyStopDuplicates > 0 && consecutiveExisting >= earlyStopDuplicates) {
                  if (dedupeStats) {
                    dedupeStats.stoppedEarly = true;
                  }
                  stoppedEarly = true;
                  break;
                }
              }
              continue;
            }
            consecutiveExisting = 0;
            collected.set(item.external_id, item);
            networkExtractedCount += 1;
            added += 1;
          }
          networkBuffer.length = 0;
          return { added, skipped };
        };

        let stagnantRounds = 0;
        let didReloadOnTransientXError = false;
        for (let round = 0; round <= maxScrollRounds; round += 1) {
          if (pendingResponseTasks.size > 0) {
            await Promise.race([
              Promise.allSettled(Array.from(pendingResponseTasks)),
              sleep(1_500),
            ]);
          }

          const { added: netAdded, skipped: netSkipped } = absorbNetworkPosts();

          let domAdded = 0;
          let domSkipped = 0;
          if (!stoppedEarly && collected.size < maxItems && (netAdded === 0 || round > 0)) {
            const domItems = await extractSocialPostsFromDom(page, platform);
            for (const item of domItems) {
              if (collected.size >= maxItems || stoppedEarly) break;
              if (collected.has(item.external_id)) continue;
              if (existingIds?.has(item.external_id)) {
                if (!seenExistingIds.has(item.external_id)) {
                  seenExistingIds.add(item.external_id);
                  if (dedupeStats) {
                    dedupeStats.skippedExisting += 1;
                  }
                  domSkipped += 1;
                  consecutiveExisting += 1;
                  if (earlyStopDuplicates > 0 && consecutiveExisting >= earlyStopDuplicates) {
                    if (dedupeStats) {
                      dedupeStats.stoppedEarly = true;
                    }
                    stoppedEarly = true;
                    break;
                  }
                }
                continue;
              }
              consecutiveExisting = 0;
              collected.set(item.external_id, item);
              domFallbackCount += 1;
              domAdded += 1;
            }
          }

          const sampleJsonPaths =
            platform === 'x' &&
            round === 0 &&
            netAdded === 0 &&
            netSkipped === 0 &&
            matchedJsonResponsesCount > 0
              ? [
                  ...matchedJsonPathnames.filter((p) => /search|timeline/i.test(p)),
                  ...matchedJsonPathnames.filter((p) => !/search|timeline/i.test(p)),
                ].slice(0, 3)
              : [];

          const roundAdded = netAdded + domAdded;
          const roundSkipped = netSkipped + domSkipped;
          if (roundAdded > 0) {
            stagnantRounds = 0;
            log(
              `[${platform}] Round ${round}: +${roundAdded} post (network=${netAdded}, dom=${domAdded}${roundSkipped > 0 ? `, skippedExisting=${roundSkipped}` : ''}, total=${collected.size}/${maxItems})`,
              'info'
            );
            if (sampleJsonPaths.length > 0) {
              log(
                `[x] Diagnostik Network Round 0 (network=0 dari ${matchedJsonResponsesCount} response JSON): sample path=[${sampleJsonPaths.join(', ')}]`,
                'info',
                {
                  jsonResponses: matchedJsonResponsesCount,
                  sampleJsonPaths,
                }
              );
            }
          } else if (roundSkipped > 0) {
            stagnantRounds = 0;
            const totalSkipped = dedupeStats?.skippedExisting ?? seenExistingIds.size;
            if (!stoppedEarly && round < maxScrollRounds) {
              log(
                `[${platform}] Round ${round}: melewati ${roundSkipped} post lama (total skipped=${totalSkipped}), lanjut scroll cari postingan berikutnya...`,
                'info',
                {
                  roundSkipped,
                  totalSkipped,
                  collected: collected.size,
                  maxItems,
                }
              );
            } else {
              log(
                `[${platform}] Round ${round}: melewati ${roundSkipped} post lama (total skipped=${totalSkipped}).`,
                'info',
                {
                  roundSkipped,
                  totalSkipped,
                  collected: collected.size,
                  maxItems,
                }
              );
            }
            if (sampleJsonPaths.length > 0) {
              log(
                `[x] Diagnostik Network Round 0 (network=0 dari ${matchedJsonResponsesCount} response JSON): sample path=[${sampleJsonPaths.join(', ')}]`,
                'info',
                {
                  jsonResponses: matchedJsonResponsesCount,
                  sampleJsonPaths,
                }
              );
            }
          } else {
            stagnantRounds += 1;
            if (platform === 'x' && round === 0 && collected.size === 0 && roundSkipped === 0) {
              const diag = await page
                .evaluate(() => {
                  const rawBody = document.body
                    ? document.body.innerText || document.body.textContent || ''
                    : '';
                  const compactBody = rawBody.replace(/\s+/g, ' ').trim();
                  return {
                    articles: document.querySelectorAll(
                      'article[data-testid="tweet"], article[role="article"], article'
                    ).length,
                    tweetTexts: document.querySelectorAll('[data-testid="tweetText"]').length,
                    statusLinks: document.querySelectorAll('a[href*="/status/"]').length,
                    emptyStates: document.querySelectorAll('[data-testid="emptyState"]').length,
                    url: window.location.href,
                    title: (document.title || '').replace(/\s+/g, ' ').trim(),
                    bodySnippet: compactBody.slice(0, 180),
                    bodyProbe: compactBody.slice(0, 600),
                  };
                })
                .catch(() => ({
                  articles: 0,
                  tweetTexts: 0,
                  statusLinks: 0,
                  emptyStates: 0,
                  url: activePage.url(),
                  title: '',
                  bodySnippet: '',
                  bodyProbe: '',
                }));

              const samplePathSuffix =
                sampleJsonPaths.length > 0
                  ? `, sample JSON path=[${sampleJsonPaths.join(', ')}]`
                  : '';

              const isBlankXPage = diag.articles === 0 && matchedJsonResponsesCount === 0;
              const blankPageSuffix = isBlankXPage
                ? `, url="${diag.url}", title="${diag.title || '(empty)'}", body="${diag.bodySnippet || '(empty)'}"`
                : '';

              log(
                `[x] Diagnostik Round 0 (0 post): article=${diag.articles}, tweetText=${diag.tweetTexts}, link /status/=${diag.statusLinks}, response JSON=${matchedJsonResponsesCount} (emptyState=${diag.emptyStates})${samplePathSuffix}${blankPageSuffix}`,
                'warn',
                {
                  articles: diag.articles,
                  tweetTexts: diag.tweetTexts,
                  statusLinks: diag.statusLinks,
                  emptyStates: diag.emptyStates,
                  jsonResponses: matchedJsonResponsesCount,
                  ...(sampleJsonPaths.length > 0 ? { sampleJsonPaths } : {}),
                  ...(isBlankXPage
                    ? {
                        url: diag.url,
                        title: diag.title,
                        bodySnippet: diag.bodySnippet,
                      }
                    : {}),
                }
              );

              if (
                !didReloadOnTransientXError &&
                diag.articles === 0 &&
                /something went wrong|try reloading|coba muat ulang|terjadi kesalahan/i.test(
                  diag.bodyProbe || diag.bodySnippet
                )
              ) {
                didReloadOnTransientXError = true;
                log(
                  '[x] Terdeteksi pesan error sementara di X pada Round 0 tanpa artikel tweet. Melakukan 1x reload halaman dan menunggu ulang elemen tweet hingga 8 detik...',
                  'warn'
                );
                await page.reload({ waitUntil: 'domcontentloaded' });
                const reloadAuthState = await detectAuthState(context, page, platform);
                if (reloadAuthState === 'unauthenticated') {
                  throw new SocialNotLoggedInError(platform);
                }
                try {
                  await page
                    .locator(
                      'article a[href*="/status/"], article[data-testid="tweet"], [data-testid="emptyState"]'
                    )
                    .first()
                    .waitFor({ state: 'attached', timeout: 8_000 });
                } catch {
                  log(
                    '[x] Elemen tweet masih belum muncul setelah 1x reload dan menunggu 8 detik.',
                    'warn'
                  );
                }
                stagnantRounds = 0;
                round -= 1;
                continue;
              }
            } else if (
              platform === 'threads' &&
              round === 0 &&
              collected.size === 0 &&
              roundSkipped === 0 &&
              matchedJsonResponsesCount === 0
            ) {
              const diag = await page
                .evaluate(() => {
                  const rawBody = document.body
                    ? document.body.innerText || document.body.textContent || ''
                    : '';
                  const compactBody = rawBody.replace(/\s+/g, ' ').trim();
                  return {
                    postLinks: document.querySelectorAll('a[href*="/post/"], a[href*="/t/"]').length,
                    url: window.location.href,
                    title: (document.title || '').replace(/\s+/g, ' ').trim(),
                    bodySnippet: compactBody.slice(0, 180),
                  };
                })
                .catch(() => ({
                  postLinks: 0,
                  url: activePage.url(),
                  title: '',
                  bodySnippet: '',
                }));

              log(
                `[threads] Diagnostik Round 0 (0 post, response JSON=0): postLinks=${diag.postLinks}, url="${diag.url}", title="${diag.title || '(empty)'}", body="${diag.bodySnippet || '(empty)'}"`,
                'warn',
                {
                  ...diag,
                  jsonResponses: matchedJsonResponsesCount,
                }
              );
            }
          }

          if (stoppedEarly) {
            log(
              `[${platform}] Scroll dihentikan lebih awal setelah bertemu ${consecutiveExisting} postingan lama berturut-turut (batas earlyStop=${earlyStopDuplicates}).`,
              'info',
              {
                consecutiveExisting,
                earlyStopDuplicates,
                skippedExisting: dedupeStats?.skippedExisting ?? seenExistingIds.size,
                collected: collected.size,
              }
            );
            break;
          }

          if (collected.size >= maxItems) {
            log(
              `[${platform}] Batas target ${maxItems} item tercapai. Menghentikan scroll.`,
              'info'
            );
            break;
          }

          if (stagnantRounds >= 3) {
            log(
              `[${platform}] Tidak ada post baru setelah ${stagnantRounds} scroll berturut-turut. Mengakhiri pencarian.`,
              'info'
            );
            break;
          }

          if (round === maxScrollRounds) {
            break;
          }

          const scrollDelta = randomIntInclusive(750, 1200);
          await page.mouse.wheel(0, scrollDelta);
          await page
            .evaluate((delta) => {
              window.scrollBy({ top: delta, behavior: 'smooth' });
            }, Math.round(scrollDelta * 0.5))
            .catch(() => {});

          const delayMs = randomIntInclusive(minScrollDelayMs, maxScrollDelayMs);
          log(
            `[${platform}] Scroll #${round + 1} (${scrollDelta}px), menunggu ${(delayMs / 1000).toFixed(1)}s...`,
            'info',
            { delayMs, collected: collected.size, maxItems }
          );
          await sleep(delayMs);

          // Check mid-run in case platform popped a login wall after scroll
          const midAuthState = await detectAuthState(context, page, platform);
          if (midAuthState === 'unauthenticated') {
            throw new SocialNotLoggedInError(platform);
          }
        }

        const results = Array.from(collected.values()).slice(0, maxItems);
        log(
          `[${platform}] Selesai scraping ${label}: ${results.length} post terkumpul (network=${networkExtractedCount}, domFallback=${domFallbackCount}).`,
          'success',
          {
            total: results.length,
            networkExtractedCount,
            domFallbackCount,
          }
        );

        return results;
      } finally {
        if (page && responseHandler) {
          page.off('response', responseHandler);
        }
        if (context) {
          try {
            await context.close();
            log(`[${platform}] Context browser Chromium berhasil ditutup.`, 'info');
          } catch (closeErr) {
            const msg = closeErr instanceof Error ? closeErr.message : String(closeErr);
            log(`[${platform}] Peringatan saat menutup context browser: ${msg}`, 'warn');
          }
        }
      }
    },
    {
      onWait: ({ activeHolder, queuePosition }) => {
        log(
          `[${platform}] Menunggu browserLock (sedang dipakai oleh ${activeHolder ?? 'unknown'}, posisi antrean #${queuePosition})...`,
          'info'
        );
      },
    }
  );
}
