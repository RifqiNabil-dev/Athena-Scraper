const NON_TRANSIENT_ERROR_NAMES = new Set([
  'GeminiNotLoggedInError',
  'GeminiRefusalError',
  'SocialNotLoggedInError',
  'AnalysisImportError',
  'ZodError',
  'RedditHttp403Error',
  'RedditRssHttp404Error',
]);

const ANALYSIS_IMPORT_ERROR_CODES = new Set([
  'EMPTY_INPUT',
  'JSON_PARSE_ERROR',
  'ZOD_VALIDATION_ERROR',
  'NO_MATCHING_POSTS',
]);

const NON_TRANSIENT_HTTP_STATUSES = new Set([400, 401, 403, 404]);
const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);

const TRANSIENT_NODE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const NON_TRANSIENT_MESSAGE_RE =
  /belum login|login:gemini|login:social|blocked by network security/i;
const NON_TRANSIENT_HTTP_4XX_RE = /(?<!\d)(?:400|401|403|404)(?!\d|\s*ms\b)/;

const TRANSIENT_NODE_MESSAGE_RE =
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/i;
const TRANSIENT_FETCH_TIMEOUT_RE =
  /fetch failed|network error|\bAbortError\b|\bTimeoutError\b|\btimeout\b|timed out|socket hang up/i;
const TRANSIENT_PLAYWRIGHT_NAV_RE =
  /net::ERR_CONNECTION_|net::ERR_NETWORK_CHANGED|net::ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|net::ERR_TIMED_OUT|Navigation timeout/i;
const TRANSIENT_HTTP_5XX_RE =
  /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*50[0234]\b|\b50[0234]\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i;

export interface NetworkRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  shouldRetry?: (err: unknown) => boolean;
  label: string;
  onRetry?: (attempt: number, maxRetries: number, delayMs: number, err: unknown) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectErrorChain(err: unknown, maxDepth = 4): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;

  while (current !== null && current !== undefined && chain.length <= maxDepth && !seen.has(current)) {
    seen.add(current);
    chain.push(current);

    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }

  return chain;
}

function extractNumericStatus(item: unknown): number | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const raw = rec.status ?? rec.statusCode;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.trunc(raw);
  }
  return null;
}

function stripUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, ' ');
}

function isNonTransientErrorItem(item: unknown): boolean {
  if (!item) return false;

  if (typeof item === 'object') {
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const code = typeof rec.code === 'string' ? rec.code.trim() : '';

    if (name && NON_TRANSIENT_ERROR_NAMES.has(name)) {
      return true;
    }
    if (code && ANALYSIS_IMPORT_ERROR_CODES.has(code)) {
      return true;
    }
    if (Array.isArray(rec.issues) && (name === 'ZodError' || code === '')) {
      return true;
    }

    const status = extractNumericStatus(item);
    if (status !== null && NON_TRANSIENT_HTTP_STATUSES.has(status)) {
      return true;
    }

    const message = typeof rec.message === 'string' ? rec.message : '';
    if (message) {
      const cleaned = stripUrls(message);
      if (NON_TRANSIENT_MESSAGE_RE.test(cleaned) || NON_TRANSIENT_HTTP_4XX_RE.test(cleaned)) {
        return true;
      }
    }
    return false;
  }

  if (typeof item === 'string') {
    const cleaned = stripUrls(item);
    return NON_TRANSIENT_MESSAGE_RE.test(cleaned) || NON_TRANSIENT_HTTP_4XX_RE.test(cleaned);
  }

  return false;
}

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_HTTP_STATUSES.has(status);
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;

  const chain = collectErrorChain(err, 4);

  // Always check non-transient exclusions first across the entire error chain
  for (const item of chain) {
    if (isNonTransientErrorItem(item)) {
      return false;
    }
  }

  for (const item of chain) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>;
      const code = typeof rec.code === 'string' ? rec.code.trim().toUpperCase() : '';
      if (code && TRANSIENT_NODE_CODES.has(code)) {
        return true;
      }

      const status = extractNumericStatus(item);
      if (status !== null && TRANSIENT_HTTP_STATUSES.has(status)) {
        return true;
      }

      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (/^(?:AbortError|TimeoutError)$/i.test(name)) {
        return true;
      }

      const message = typeof rec.message === 'string' ? rec.message : '';
      const combined = name ? `${name}: ${message}` : message;
      if (
        combined &&
        (TRANSIENT_NODE_MESSAGE_RE.test(combined) ||
          TRANSIENT_FETCH_TIMEOUT_RE.test(combined) ||
          TRANSIENT_PLAYWRIGHT_NAV_RE.test(combined) ||
          TRANSIENT_HTTP_5XX_RE.test(combined))
      ) {
        return true;
      }
    } else if (typeof item === 'string') {
      if (
        TRANSIENT_NODE_MESSAGE_RE.test(item) ||
        TRANSIENT_FETCH_TIMEOUT_RE.test(item) ||
        TRANSIENT_PLAYWRIGHT_NAV_RE.test(item) ||
        TRANSIENT_HTTP_5XX_RE.test(item)
      ) {
        return true;
      }
    }
  }

  return false;
}

export async function withNetworkRetry<T>(
  fn: () => Promise<T>,
  options: NetworkRetryOptions
): Promise<T> {
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 2));
  const baseDelayMs = Math.max(0, Math.trunc(options.baseDelayMs ?? 2_000));
  const shouldRetry = options.shouldRetry ?? isTransientNetworkError;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !shouldRetry(err)) {
        throw err;
      }

      attempt += 1;
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      options.onRetry?.(attempt, maxRetries, delayMs, err);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
}
