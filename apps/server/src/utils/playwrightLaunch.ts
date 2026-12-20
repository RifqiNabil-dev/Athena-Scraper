import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext } from 'playwright';

const FALLBACK_CHROMIUM_MAJOR = '136';
let cachedChromiumMajorVersion: string | null = null;

/**
 * Plain JavaScript string passed to `context.addInitScript(...)` so `tsx`/esbuild
 * never injects `__name(...)` helpers into browser context.
 */
export const STEALTH_INIT_SCRIPT = `
(() => {
  try {
    const navProto = Object.getPrototypeOf(navigator);
    if (navProto) {
      Object.defineProperty(navProto, 'webdriver', {
        get: function () { return undefined; },
        configurable: true
      });
      Object.defineProperty(navProto, 'languages', {
        get: function () { return ['id-ID', 'id', 'en-US', 'en']; },
        configurable: true
      });
    }
  } catch (e) {}
  try {
    if (Object.prototype.hasOwnProperty.call(navigator, 'webdriver')) {
      delete navigator.webdriver;
    }
  } catch (e) {}
})();
`;

export function detectPlaywrightChromiumMajorVersion(): string {
  if (cachedChromiumMajorVersion) {
    return cachedChromiumMajorVersion;
  }

  try {
    const pwPkgDir = path.dirname(require.resolve('playwright/package.json'));
    const pwCoreDir = path.dirname(
      require.resolve('playwright-core/package.json', { paths: [pwPkgDir] })
    );
    const browsersJsonPath = path.join(pwCoreDir, 'browsers.json');
    const parsed = JSON.parse(fs.readFileSync(browsersJsonPath, 'utf8')) as {
      browsers?: Array<{ name?: string; browserVersion?: string }>;
    };
    const chromiumEntry = parsed.browsers?.find((b) => b.name === 'chromium');
    const majorMatch = chromiumEntry?.browserVersion?.match(/^(\d+)\./);
    if (majorMatch && majorMatch[1]) {
      cachedChromiumMajorVersion = majorMatch[1];
      return cachedChromiumMajorVersion;
    }
  } catch {
    // Fallback to safe modern Chrome major version below
  }

  cachedChromiumMajorVersion = FALLBACK_CHROMIUM_MAJOR;
  return cachedChromiumMajorVersion;
}

export function resolveStealthUserAgent(overrideUserAgent?: string): string {
  const explicitOverride = overrideUserAgent?.trim();
  if (explicitOverride) {
    return explicitOverride;
  }

  const envUserAgent = process.env.PLAYWRIGHT_USER_AGENT?.trim();
  if (envUserAgent) {
    return envUserAgent;
  }

  const platformToken =
    process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
  const major = detectPlaywrightChromiumMajorVersion();
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function buildStealthChromiumArgs(extraArgs?: readonly string[]): string[] {
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--window-size=1280,850',
    '--no-default-browser-check',
    '--no-first-run',
    '--disable-dev-shm-usage',
  ];

  if (process.env.PLAYWRIGHT_NO_SANDBOX === 'true') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  if (extraArgs && extraArgs.length > 0) {
    for (const arg of extraArgs) {
      if (arg && !args.includes(arg)) {
        args.push(arg);
      }
    }
  }

  return args;
}

export function isMissingChromiumChannelError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /executable doesn't exist|executable does not exist|failed to launch.*executable|unsupported chromium channel|channel .* is not|distribution .* is not found|not installed|cannot find|ENOENT/i.test(
    message
  );
}

export interface StealthPersistentContextOptions {
  headless?: boolean;
  viewport?: { width: number; height: number } | null;
  userAgent?: string;
  locale?: string;
  timezoneId?: string;
  extraArgs?: readonly string[];
}

export async function launchStealthPersistentContext(
  profileDir: string,
  options?: StealthPersistentContextOptions
): Promise<BrowserContext> {
  const headless = options?.headless ?? true;
  const viewport =
    options?.viewport === undefined ? { width: 1280, height: 850 } : options.viewport;
  const userAgent = resolveStealthUserAgent(options?.userAgent);
  const locale = options?.locale?.trim() || 'id-ID';
  const timezoneId =
    options?.timezoneId?.trim() ||
    (process.env.TZ || '').trim().replace(/^:/, '') ||
    'Asia/Jakarta';
  const args = buildStealthChromiumArgs(options?.extraArgs);

  const baseOptions = {
    headless,
    viewport,
    userAgent,
    locale,
    timezoneId,
    args,
    ignoreDefaultArgs: ['--enable-automation'],
  };

  let context: BrowserContext;
  if (headless) {
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        ...baseOptions,
        channel: 'chromium',
      });
    } catch (err) {
      if (!isMissingChromiumChannelError(err)) {
        throw err;
      }
      context = await chromium.launchPersistentContext(profileDir, baseOptions);
    }
  } else {
    context = await chromium.launchPersistentContext(profileDir, baseOptions);
  }

  await context.addInitScript(STEALTH_INIT_SCRIPT);
  for (const existingPage of context.pages()) {
    await existingPage.evaluate(STEALTH_INIT_SCRIPT).catch(() => {});
  }

  return context;
}
