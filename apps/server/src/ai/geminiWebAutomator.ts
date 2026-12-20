import { eq } from 'drizzle-orm';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright';
import { env } from '../config/env.js';
import { getBrowserProfilePath } from '../config/paths.js';
import { db, scrapeJobs, type ScrapeJob } from '../db/index.js';
import type { LogLevel } from '../scrapers/types.js';
import { withBrowserLock } from '../services/browserLock.js';
import { emitJobLog, emitJobStatus, type JobStatusPayload } from '../services/jobRunner.js';
import {
  AnalysisImportError,
  importAnalysisResult,
  type ImportAnalysisSummary,
} from './importer.js';
import {
  buildAnalysisPrompt,
  clampAnalyzeLimit,
  type PromptBuildResult,
} from './promptBuilder.js';

export const GEMINI_LOGIN_REQUIRED_MESSAGE =
  'Sesi Gemini Web belum login. Jalankan `npm run login:gemini` terlebih dahulu.';

const DEFAULT_GEMINI_URL = 'https://gemini.google.com/app';
const DEFAULT_GEMINI_LOGIN_URL = 'https://gemini.google.com';
const DEFAULT_RESPONSE_TIMEOUT_MS = 180_000;
const DEFAULT_STABILITY_MS = 3_000;
const POLL_INTERVAL_MS = 500;

const EDITOR_SELECTORS = [
  'rich-textarea div[contenteditable="true"]',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  '[contenteditable="true"][aria-label*="prompt" i]',
  '[contenteditable="true"][aria-label*="Gemini" i]',
  '[contenteditable="true"][data-placeholder]',
  'textarea[aria-label*="prompt" i]',
  'textarea',
] as const;

const SEND_BUTTON_SELECTORS = [
  'button.send-button:not(.stop)',
  'button[aria-label*="Send message" i]',
  'button[aria-label*="Kirim pesan" i]',
  'button[aria-label="Send" i]',
  'button[aria-label="Kirim" i]',
  'button[data-test-id="send-button"]',
] as const;

const STOP_BUTTON_SELECTORS = [
  'button[aria-label*="Stop generating" i]',
  'button[aria-label*="Stop response" i]',
  'button[aria-label*="Hentikan" i]',
  'button[aria-label="Stop" i]',
  'button.stop-button',
  'button[data-test-id="stop-button"]',
  'button.send-button.stop',
  '.send-button.stop',
] as const;

const RESPONSE_SELECTORS = [
  'message-content.model-response-text',
  'model-response message-content',
  'model-response .markdown',
  '.model-response-text .markdown',
  '[data-message-author-role="model"]',
  '.model-response',
] as const;

export class GeminiNotLoggedInError extends Error {
  constructor(message = GEMINI_LOGIN_REQUIRED_MESSAGE) {
    super(message);
    this.name = 'GeminiNotLoggedInError';
  }
}

export interface RunGeminiAnalysisOptions {
  limit?: number;
  headless?: boolean;
  jobId?: number | null;
  timeoutMs?: number;
  stabilityMs?: number;
  url?: string;
  onLog?: (message: string, level?: LogLevel, meta?: Record<string, unknown>) => void;
}

export interface GeminiAnalysisRunResult {
  promptResult: PromptBuildResult;
  rawResponseText: string;
  importSummary: ImportAnalysisSummary;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildChromiumArgs(): string[] {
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

async function launchGeminiContext(headless: boolean): Promise<{
  context: BrowserContext;
  profileDir: string;
}> {
  const profileDir = getBrowserProfilePath('gemini');
  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    viewport: { width: 1280, height: 800 },
    args: buildChromiumArgs(),
    ignoreDefaultArgs: ['--enable-automation'],
  });
  return { context, profileDir };
}

async function findFirstVisibleLocator(page: Page, selectors: readonly string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    try {
      if (await loc.isVisible()) {
        return loc;
      }
    } catch {
      // Ignore transient DOM detachment
    }
  }
  return null;
}

async function isUnauthenticatedPage(page: Page): Promise<boolean> {
  const currentUrl = page.url();
  if (/accounts\.google\.com|ServiceLogin|\/v3\/signin/i.test(currentUrl)) {
    return true;
  }

  try {
    return await page.evaluate(() => {
      const loggedInSelectors = [
        'a[href*="SignOutOptions"]',
        'button[aria-label*="Google Account" i]',
        'a[aria-label*="Google Account" i]',
        'button[aria-label*="Akun Google" i]',
        'a[aria-label*="Akun Google" i]',
      ];

      for (const sel of loggedInSelectors) {
        const el = document.querySelector(sel);
        if (el) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none'
          ) {
            return false;
          }
        }
      }

      const signInSelectors = [
        'a[href*="accounts.google.com/ServiceLogin"]',
        'a[href*="accounts.google.com/v3/signin"]',
        'a[href*="accounts.google.com/InteractiveLogin"]',
      ];

      for (const sel of signInSelectors) {
        const el = document.querySelector(sel);
        if (el) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none'
          ) {
            return true;
          }
        }
      }

      return false;
    });
  } catch {
    return /accounts\.google\.com|ServiceLogin|\/v3\/signin/i.test(page.url());
  }
}

async function waitForAuthenticatedEditor(page: Page, maxWaitMs = 15_000): Promise<Locator> {
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    if (await isUnauthenticatedPage(page)) {
      throw new GeminiNotLoggedInError();
    }

    const editor = await findFirstVisibleLocator(page, EDITOR_SELECTORS);
    if (editor) {
      // Double-check after editor appears in case guest mode displays a sign-in button
      if (await isUnauthenticatedPage(page)) {
        throw new GeminiNotLoggedInError();
      }
      return editor;
    }

    await sleep(400);
  }

  if (await isUnauthenticatedPage(page)) {
    throw new GeminiNotLoggedInError();
  }

  throw new Error(
    'Editor chat Gemini Web (rich-textarea / contenteditable) tidak ditemukan setelah halaman dimuat. Pastikan sesi login valid atau cek perubahan DOM Gemini Web.'
  );
}

interface ResponseSnapshot {
  isStopVisible: boolean;
  responseCount: number;
  latestText: string;
  preferredCodeText: string | null;
}

async function readResponseSnapshot(page: Page): Promise<ResponseSnapshot> {
  return page.evaluate(
    ({ stopSelectors, responseSelectors }) => {
      let isStopVisible = false;
      for (const sel of stopSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const node of Array.from(nodes)) {
          const rect = node.getBoundingClientRect();
          const style = window.getComputedStyle(node);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none'
          ) {
            isStopVisible = true;
            break;
          }
        }
        if (isStopVisible) break;
      }

      let matchedNodes: Element[] = [];
      for (const sel of responseSelectors) {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length > 0) {
          matchedNodes = found;
          break;
        }
      }

      if (matchedNodes.length === 0) {
        return {
          isStopVisible,
          responseCount: 0,
          latestText: '',
          preferredCodeText: null,
        };
      }

      const latestEl = matchedNodes[matchedNodes.length - 1] as HTMLElement;
      const latestText = (latestEl.innerText || latestEl.textContent || '').trim();

      let preferredCodeText: string | null = null;
      const codeNodes = Array.from(
        latestEl.querySelectorAll('pre code, code-block code, code[data-test-id="code-content"]')
      );
      for (let i = codeNodes.length - 1; i >= 0; i -= 1) {
        const codeText = (codeNodes[i].textContent || '').trim();
        if (codeText.includes('processed_post_ids') && codeText.includes('{')) {
          preferredCodeText = codeText;
          break;
        }
      }

      return {
        isStopVisible,
        responseCount: matchedNodes.length,
        latestText,
        preferredCodeText,
      };
    },
    {
      stopSelectors: [...STOP_BUTTON_SELECTORS],
      responseSelectors: [...RESPONSE_SELECTORS],
    }
  );
}

async function insertPromptInstantly(editor: Locator, promptText: string): Promise<void> {
  await editor.click();

  const populatedLength = await editor.evaluate((el, text) => {
    const htmlEl = el as HTMLElement;
    htmlEl.focus();

    if (htmlEl instanceof HTMLTextAreaElement || htmlEl instanceof HTMLInputElement) {
      htmlEl.value = text;
      htmlEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text,
        })
      );
      htmlEl.dispatchEvent(new Event('change', { bubbles: true }));
      return htmlEl.value.trim().length;
    }

    // Clear existing content inside contenteditable editor
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(htmlEl);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }

    if (!inserted || (htmlEl.innerText || htmlEl.textContent || '').trim().length === 0) {
      htmlEl.innerText = text;
      htmlEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text,
        })
      );
      htmlEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    return (htmlEl.innerText || htmlEl.textContent || '').trim().length;
  }, promptText);

  if (populatedLength === 0) {
    await editor.fill(promptText);
  }
}

async function clickSendButton(page: Page, editor: Locator): Promise<void> {
  const deadline = Date.now() + 5_000;

  while (Date.now() < deadline) {
    for (const selector of SEND_BUTTON_SELECTORS) {
      const btn = page.locator(selector).first();
      try {
        if ((await btn.isVisible()) && (await btn.isEnabled())) {
          await btn.click();
          return;
        }
      } catch {
        // Continue trying selectors
      }
    }
    await sleep(200);
  }

  // Fallback to Enter if no send button selector matched
  await editor.press('Enter');
}

async function waitForGeminiResponse(
  page: Page,
  initialResponseCount: number,
  timeoutMs: number,
  stabilityMs: number,
  log: (msg: string, level?: LogLevel, meta?: Record<string, unknown>) => void
): Promise<string> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let sawStopButton = false;
  let lastText = '';
  let lastLength = 0;
  let stableSince: number | null = null;
  let lastProgressLogAt = startedAt;

  while (Date.now() < deadline) {
    const snap = await readResponseSnapshot(page);
    const now = Date.now();
    const hasNewResponse =
      snap.responseCount > initialResponseCount && snap.latestText.length > 0;

    if (snap.isStopVisible) {
      if (!sawStopButton) {
        sawStopButton = true;
        log('Gemini sedang men-generate respons (tombol Stop aktif)...', 'info');
      }
      stableSince = null;
      lastText = snap.latestText;
      lastLength = snap.latestText.length;
    } else if (hasNewResponse) {
      if (sawStopButton && stableSince === null) {
        log(
          `Tombol Stop telah hilang. Memantau kestabilan teks respons minimal ${Math.round(
            stabilityMs / 1000
          )} detik...`,
          'info'
        );
      }

      if (snap.latestText.length !== lastLength || snap.latestText !== lastText) {
        lastText = snap.latestText;
        lastLength = snap.latestText.length;
        stableSince = now;
      } else {
        if (stableSince === null) {
          stableSince = now;
        }
        if (now - stableSince >= stabilityMs) {
          log(
            `Respons Gemini selesai dan stabil (${lastLength} karakter, ${(
              (now - startedAt) /
              1000
            ).toFixed(1)}s).`,
            'success',
            { responseLength: lastLength }
          );
          if (snap.preferredCodeText) {
            return `\`\`\`json\n${snap.preferredCodeText}\n\`\`\``;
          }
          return snap.latestText;
        }
      }
    }

    if (now - lastProgressLogAt >= 15_000) {
      lastProgressLogAt = now;
      log(
        `Menunggu respons Gemini Web... (${Math.round(
          (now - startedAt) / 1000
        )}s, stopButton=${snap.isStopVisible}, length=${snap.latestText.length})`,
        'info'
      );
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(
    `Timeout menunggu respons Gemini Web setelah ${Math.round(timeoutMs / 1000)} detik.`
  );
}

export async function openGeminiLoginSession(): Promise<void> {
  const targetUrl = process.env.GEMINI_WEB_URL || DEFAULT_GEMINI_LOGIN_URL;

  await withBrowserLock('gemini-login', async () => {
    const { context, profileDir } = await launchGeminiContext(false);
    let closed = false;

    const closeContextSafely = async () => {
      if (closed) return;
      closed = true;
      try {
        await context.close();
      } catch {
        // Context may already be closed by the user
      }
    };

    const onSignal = () => {
      void closeContextSafely();
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      console.log(`[login:gemini] Profil browser persisten: ${profileDir}`);
      console.log(`[login:gemini] Membuka Chromium (non-headless) ke ${targetUrl}...`);
      console.log(
        '[login:gemini] Silakan login ke akun Google Anda sampai halaman chat Gemini siap digunakan.'
      );
      console.log(
        '[login:gemini] Setelah login selesai, TUTUP jendela browser Chromium untuk menyimpan sesi profil.'
      );

      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

      await new Promise<void>((resolve) => {
        const done = () => {
          closed = true;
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
      });

      console.log(`[login:gemini] Sesi profil Gemini Web tersimpan di: ${profileDir}`);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await closeContextSafely();
    }
  });
}

export async function runGeminiWebAnalysis(
  options?: RunGeminiAnalysisOptions
): Promise<GeminiAnalysisRunResult> {
  const limit = clampAnalyzeLimit(options?.limit);
  const headless = options?.headless ?? env.PLAYWRIGHT_HEADLESS;
  const jobId = options?.jobId ?? null;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
  const stabilityMs = options?.stabilityMs ?? DEFAULT_STABILITY_MS;
  const targetUrl = options?.url || process.env.GEMINI_WEB_URL || DEFAULT_GEMINI_URL;

  const log = (
    message: string,
    level: LogLevel = 'info',
    meta?: Record<string, unknown>
  ) => {
    emitJobLog(jobId, 'gemini', message, level, meta);
    options?.onLog?.(message, level, meta);
  };

  return withBrowserLock(
    'gemini-web',
    async () => {
      const promptResult = buildAnalysisPrompt({ limit });
      if (promptResult.postCount === 0) {
        log('Tidak ada raw_posts pending (is_analyzed = 0) untuk dianalisis.', 'warn');
        return {
          promptResult,
          rawResponseText: '',
          importSummary: {
            processedPostsRequested: 0,
            postsMarkedAnalyzed: 0,
            painPointsInserted: 0,
            appIdeasCreated: 0,
            appIdeasUpdated: 0,
            skippedUnknownPostIds: 0,
          },
        };
      }

      const budgetSummary = promptResult.trimmedByCharBudget
        ? `dipangkas char budget dari limit ${promptResult.limit} (teks post ${promptResult.totalPostsChars.toLocaleString('id-ID')} kar)`
        : `sesuai kuota batch (teks post ${promptResult.totalPostsChars.toLocaleString('id-ID')} kar)`;

      log(
        `Batch prompt siap: ${promptResult.postCount} raw_posts terpilih (${budgetSummary}, trimmedByCharBudget=${promptResult.trimmedByCharBudget}), total prompt ${promptResult.prompt.length.toLocaleString('id-ID')} karakter, konteks ide eksisting ${promptResult.existingIdeaTitles.length} dari ${promptResult.totalActiveIdeasInDb} ide aktif.`,
        'info',
        {
          postCount: promptResult.postCount,
          limit: promptResult.limit,
          trimmedByCharBudget: promptResult.trimmedByCharBudget,
          totalPostsChars: promptResult.totalPostsChars,
          promptLength: promptResult.prompt.length,
          existingIdeasInjected: promptResult.existingIdeaTitles.length,
          totalActiveIdeasInDb: promptResult.totalActiveIdeasInDb,
        }
      );

      let context: BrowserContext | null = null;
      try {
        log(
          `Meluncurkan Chromium Playwright (headless=${headless}) menggunakan profil persisten gemini...`,
          'info'
        );
        const launched = await launchGeminiContext(headless);
        context = launched.context;

        const page = context.pages()[0] ?? (await context.newPage());
        log(`Membuka Gemini Web: ${targetUrl}`, 'info');
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });

        log('Memeriksa status login sesi Gemini Web...', 'info');
        const editor = await waitForAuthenticatedEditor(page);
        log('Sesi Gemini Web terverifikasi dan editor chat siap.', 'info');

        const initialSnapshot = await readResponseSnapshot(page);
        log(
          `Memasukkan prompt (${promptResult.prompt.length} karakter) secara instan ke editor...`,
          'info'
        );
        await insertPromptInstantly(editor, promptResult.prompt);

        log('Mengirim prompt ke Gemini Web...', 'info');
        await clickSendButton(page, editor);

        log(
          `Menunggu respons Gemini Web selesai (stabil >= ${Math.round(
            stabilityMs / 1000
          )}s, timeout ${Math.round(timeoutMs / 1000)}s)...`,
          'info'
        );
        const rawResponseText = await waitForGeminiResponse(
          page,
          initialSnapshot.responseCount,
          timeoutMs,
          stabilityMs,
          log
        );

        log('Mengekstrak, memvalidasi (Zod), dan mengimpor hasil JSON ke SQLite...', 'info');
        let importSummary: ImportAnalysisSummary;
        try {
          importSummary = importAnalysisResult(rawResponseText);
        } catch (importErr) {
          if (importErr instanceof AnalysisImportError && importErr.code === 'JSON_PARSE_ERROR') {
            log(
              `Respons JSON Gemini Web gagal di-parse (${rawResponseText.length.toLocaleString('id-ID')} karakter) — kemungkinan respons terpotong atau tidak lengkap. Saran: turunkan batchSize (mis. ke 20–25) atau gunakan Mode Fallback Manual (Copy Prompt & Import JSON).`,
              'warn',
              {
                code: importErr.code,
                responseLength: rawResponseText.length,
                postCount: promptResult.postCount,
                promptLength: promptResult.prompt.length,
              }
            );
          }
          throw importErr;
        }

        log(
          `Impor selesai: ${importSummary.postsMarkedAnalyzed} post ditandai analyzed, ${importSummary.painPointsInserted} pain points, ${importSummary.appIdeasCreated} ide baru, ${importSummary.appIdeasUpdated} ide diperbarui.`,
          'success',
          importSummary as unknown as Record<string, unknown>
        );

        return {
          promptResult,
          rawResponseText,
          importSummary,
        };
      } finally {
        if (context) {
          try {
            await context.close();
            log('Context browser Chromium berhasil ditutup.', 'info');
          } catch (closeErr) {
            const msg = closeErr instanceof Error ? closeErr.message : String(closeErr);
            log(`Peringatan saat menutup context browser: ${msg}`, 'warn');
          }
        }
      }
    },
    {
      onWait: ({ activeHolder, queuePosition }) => {
        log(
          `Menunggu browserLock (sedang dipakai oleh ${activeHolder ?? 'unknown'}, posisi antrean #${queuePosition})...`,
          'info'
        );
      },
    }
  );
}

export function startGeminiAnalyzeJobWithCompletion(options?: {
  limit?: number;
  headless?: boolean;
}): { job: ScrapeJob; completion: Promise<JobStatusPayload> } {
  const limit = clampAnalyzeLimit(options?.limit);
  const headless = options?.headless ?? env.PLAYWRIGHT_HEADLESS;
  const createdAt = new Date().toISOString();
  const queryOrTarget = `gemini-web:limit=${limit}`;

  const job = db
    .insert(scrapeJobs)
    .values({
      source: 'gemini',
      query_or_target: queryOrTarget,
      status: 'running',
      items_found: 0,
      created_at: createdAt,
      finished_at: null,
    })
    .returning()
    .get();

  emitJobLog(
    job.id,
    'gemini',
    `Job #${job.id} started (gemini-web analysis, limit=${limit}, headless=${headless})`,
    'info'
  );
  emitJobStatus({
    jobId: job.id,
    source: 'gemini',
    status: 'running',
    items_found: 0,
    finished_at: null,
  });

  const completion = (async (): Promise<JobStatusPayload> => {
    try {
      const result = await runGeminiWebAnalysis({
        limit,
        headless,
        jobId: job.id,
      });

      const finishedAt = new Date().toISOString();
      const itemsProcessed = result.importSummary.postsMarkedAnalyzed;

      db.update(scrapeJobs)
        .set({
          status: 'completed',
          items_found: itemsProcessed,
          finished_at: finishedAt,
        })
        .where(eq(scrapeJobs.id, job.id))
        .run();

      const completedPayload: JobStatusPayload = {
        jobId: job.id,
        source: 'gemini',
        status: 'completed',
        items_found: itemsProcessed,
        finished_at: finishedAt,
      };
      emitJobStatus(completedPayload);
      return completedPayload;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const finishedAt = new Date().toISOString();

      try {
        db.update(scrapeJobs)
          .set({
            status: 'failed',
            finished_at: finishedAt,
          })
          .where(eq(scrapeJobs.id, job.id))
          .run();
      } catch (dbErr) {
        console.error(`[job#${job.id}] Failed to update scrape_jobs status:`, dbErr);
      }

      emitJobLog(job.id, 'gemini', `Job #${job.id} failed: ${errorMessage}`, 'error');
      const failedPayload: JobStatusPayload = {
        jobId: job.id,
        source: 'gemini',
        status: 'failed',
        items_found: 0,
        error: errorMessage,
        finished_at: finishedAt,
      };
      emitJobStatus(failedPayload);
      return failedPayload;
    }
  })();

  return { job, completion };
}

export function startGeminiAnalyzeJob(options?: {
  limit?: number;
  headless?: boolean;
}): ScrapeJob {
  return startGeminiAnalyzeJobWithCompletion(options).job;
}
