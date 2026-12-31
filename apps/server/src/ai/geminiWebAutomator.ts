import { eq } from 'drizzle-orm';
import type { BrowserContext, Locator, Page } from 'playwright';
import { env } from '../config/env.js';
import { getBrowserProfilePath } from '../config/paths.js';
import { db, scrapeJobs, type ScrapeJob } from '../db/index.js';
import type { LogLevel } from '../scrapers/types.js';
import { withBrowserLock } from '../services/browserLock.js';
import { emitJobLog, emitJobStatus, type JobStatusPayload } from '../services/jobRunner.js';
import { withNetworkRetry } from '../utils/networkRetry.js';
import { launchStealthPersistentContext } from '../utils/playwrightLaunch.js';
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
const POST_INSERT_SETTLE_MS = 350;
const EDITOR_HYDRATION_SETTLE_MS = 1_300;
const INCOMPLETE_JSON_EXTRA_GRACE_MS = 7_000;
const SEND_BUTTON_READY_TIMEOUT_MS = 6_000;
const SUBMIT_VERIFY_WINDOW_MS = 2_800;
const SUBMIT_FAIL_FAST_GRACE_MS = 5_000;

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
  'button[aria-label*="Kirim perintah" i]',
  'button[aria-label="Send" i]',
  'button[aria-label="Kirim" i]',
  'button[aria-label*="Submit" i]',
  'button[data-test-id="send-button"]',
  'button.submit:not(.stop)',
] as const;

const USER_QUERY_SELECTORS = [
  'user-query',
  'user-query-content',
  '[data-message-author-role="user"]',
  '.user-query-container',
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

export class GeminiRefusalError extends Error {
  public readonly responsePreview: string;
  public readonly reason: string;
  public readonly postIds: number[];

  constructor(
    message: string,
    responsePreview = '',
    reason = 'explicit-ai-refusal',
    postIds: number[] = []
  ) {
    super(message);
    this.name = 'GeminiRefusalError';
    this.responsePreview = responsePreview;
    this.reason = reason;
    this.postIds = [...postIds];
  }
}

export function formatBatchPostIds(postIds: number[]): string {
  if (postIds.length === 0) return '';
  if (postIds.length <= 25) {
    return postIds.map((id) => `#${id}`).join(', ');
  }
  const preview = postIds
    .slice(0, 15)
    .map((id) => `#${id}`)
    .join(', ');
  const remaining = postIds.length - 15;
  let minId = postIds[0];
  let maxId = postIds[0];
  for (let i = 1; i < postIds.length; i += 1) {
    if (postIds[i] < minId) minId = postIds[i];
    if (postIds[i] > maxId) maxId = postIds[i];
  }
  return `${preview}, ... (+${remaining} lainnya, #${minId}–#${maxId})`;
}

export interface GeminiRefusalDetection {
  isRefusal: boolean;
  preview: string;
  reason: string | null;
}

const EXPLICIT_AI_REFUSAL_PATTERNS: readonly RegExp[] = [
  /maaf,?\s*saya\s+hanya\s+model\s+ai/i,
  /saya\s+hanya(?:lah)?\s+model\s+(?:ai|bahasa)/i,
  /sebagai\s+model\s+(?:ai|bahasa)/i,
  /tidak\s+(?:dapat|bisa)\s+membantu(?:\s+dengan\s+permintaan)?/i,
  /tidak\s+(?:dapat|bisa)\s+(?:memenuhi|memproses)\s+permintaan/i,
  /tidak\s+(?:dapat|bisa)\s+mengakses/i,
  /i(?:'m|’m|\s+am)\s+(?:just|only)\s+a\s+(?:large\s+)?language\s+model/i,
  /\bas\s+an\s+ai\b/i,
  /\b(?:can't|can’t|cannot)\s+help\s+with\s+(?:that|this)\b/i,
  /\b(?:can't|can’t|cannot)\s+assist\s+with\b/i,
  /\bunable\s+to\s+(?:help|assist)\s+with\b/i,
];

export function detectGeminiRefusalResponse(rawText: string): GeminiRefusalDetection {
  const trimmed = (rawText ?? '').trim();
  const collapsed = trimmed.replace(/\s+/g, ' ').trim();
  const preview =
    collapsed.length <= 220 ? collapsed : `${collapsed.slice(0, 217).trimEnd()}...`;

  if (!trimmed) {
    return { isRefusal: false, preview: '', reason: null };
  }

  if (trimmed.includes('{') && trimmed.includes('"processed_post_ids"')) {
    return { isRefusal: false, preview, reason: null };
  }

  if (trimmed.includes('{')) {
    return { isRefusal: false, preview, reason: null };
  }

  for (const pattern of EXPLICIT_AI_REFUSAL_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { isRefusal: true, preview, reason: 'explicit-ai-refusal' };
    }
  }

  if (trimmed.length > 0 && trimmed.length <= 450 && !/```json/i.test(trimmed)) {
    return { isRefusal: true, preview, reason: 'short-non-json-response' };
  }

  return { isRefusal: false, preview, reason: null };
}

export interface RunGeminiAnalysisOptions {
  limit?: number;
  headless?: boolean;
  jobId?: number | null;
  timeoutMs?: number;
  stabilityMs?: number;
  retryBaseDelayMs?: number;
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

async function launchGeminiContext(headless: boolean): Promise<{
  context: BrowserContext;
  profileDir: string;
}> {
  const profileDir = getBrowserProfilePath('gemini');
  const context = await launchStealthPersistentContext(profileDir, {
    headless,
    viewport: { width: 1280, height: 800 },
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
          composed: true,
          cancelable: true,
          inputType: 'insertText',
          data: text,
        })
      );
      htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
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
    }

    // Always dispatch input & change so Angular/Quill updates form state and enables the send button
    htmlEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        cancelable: true,
        inputType: 'insertText',
      })
    );
    htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    return (htmlEl.innerText || htmlEl.textContent || '').trim().length;
  }, promptText);

  if (populatedLength === 0) {
    await editor.fill(promptText);
    await editor.evaluate((el) => {
      const htmlEl = el as HTMLElement;
      htmlEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          cancelable: true,
          inputType: 'insertText',
        })
      );
      htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    });
  }

  // Give Angular/Quill a brief settle window to finish processing long prompts (20k–30k chars)
  await sleep(POST_INSERT_SETTLE_MS);
}

interface ActiveSendButtonMatch {
  button: Locator;
  selector: string;
}

async function findActiveSendButton(page: Page): Promise<ActiveSendButtonMatch | null> {
  for (const selector of SEND_BUTTON_SELECTORS) {
    const candidates = page.locator(selector);
    let count = 0;
    try {
      count = Math.min(await candidates.count(), 5);
    } catch {
      continue;
    }

    for (let i = 0; i < count; i += 1) {
      const btn = candidates.nth(i);
      try {
        if (!(await btn.isVisible()) || !(await btn.isEnabled())) {
          continue;
        }

        const isDomReady = await btn.evaluate((el) => {
          const buttonEl = el as HTMLButtonElement;
          if (buttonEl.disabled) {
            return false;
          }
          const ariaDisabled = (buttonEl.getAttribute('aria-disabled') || '').trim().toLowerCase();
          if (ariaDisabled === 'true') {
            return false;
          }
          if (
            buttonEl.classList.contains('disabled') ||
            buttonEl.classList.contains('mat-mdc-button-disabled') ||
            buttonEl.classList.contains('stop')
          ) {
            return false;
          }
          const ariaLabel = (buttonEl.getAttribute('aria-label') || '').trim();
          if (/\b(stop|hentikan)\b/i.test(ariaLabel)) {
            return false;
          }
          return true;
        });

        if (isDomReady) {
          return { button: btn, selector };
        }
      } catch {
        // Ignore transient DOM detachment and continue checking candidates
      }
    }
  }

  return null;
}

async function waitForActiveSendButton(
  page: Page,
  timeoutMs: number
): Promise<ActiveSendButtonMatch | null> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const match = await findActiveSendButton(page);
    if (match) {
      return match;
    }
    await sleep(200);
  }

  return findActiveSendButton(page);
}

interface DomSubmissionMetrics {
  editorFound: boolean;
  editorLength: number;
  userQueryCount: number;
}

async function readDomSubmissionMetrics(page: Page): Promise<DomSubmissionMetrics> {
  return page.evaluate(
    ({ editorSelectors, userQuerySelectors }) => {
      let editorFound = false;
      let editorLength = 0;

      for (const sel of editorSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const node of Array.from(nodes)) {
          const htmlEl = node as HTMLElement;
          const rect = htmlEl.getBoundingClientRect();
          const style = window.getComputedStyle(htmlEl);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none'
          ) {
            editorFound = true;
            if (htmlEl instanceof HTMLTextAreaElement || htmlEl instanceof HTMLInputElement) {
              editorLength = htmlEl.value.trim().length;
            } else {
              editorLength = (htmlEl.innerText || htmlEl.textContent || '').trim().length;
            }
            break;
          }
        }
        if (editorFound) break;
      }

      let userQueryCount = 0;
      for (const sel of userQuerySelectors) {
        const found = document.querySelectorAll(sel);
        if (found.length > 0) {
          userQueryCount = found.length;
          break;
        }
      }

      return {
        editorFound,
        editorLength,
        userQueryCount,
      };
    },
    {
      editorSelectors: [...EDITOR_SELECTORS],
      userQuerySelectors: [...USER_QUERY_SELECTORS],
    }
  );
}

interface SubmissionBaseline {
  initialResponseCount: number;
  initialUserQueryCount: number;
  initialUrl: string;
  shrinkThreshold: number;
}

interface SubmissionCheckState {
  submitted: boolean;
  reason: string | null;
  editorWiped: boolean;
  editorFound: boolean;
  editorLength: number;
  isStopVisible: boolean;
  responseCount: number;
  userQueryCount: number;
  currentUrl: string;
}

function extractGeminiChatSessionId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/\/app\/([A-Za-z0-9_-]+)\/?$/);
    if (!match) return null;
    const candidate = match[1];
    if (/^(?:download|settings|updates|faq|privacy|terms)$/i.test(candidate)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function hasTransitionedToChatSessionUrl(initialUrl: string, currentUrl: string): boolean {
  if (!currentUrl || currentUrl === initialUrl) return false;
  const initialChatId = extractGeminiChatSessionId(initialUrl);
  const currentChatId = extractGeminiChatSessionId(currentUrl);
  return initialChatId === null && currentChatId !== null;
}

function hasBalancedAnalysisJsonObject(rawText: string): boolean {
  const text = rawText.trim();
  if (!text.includes('"processed_post_ids"') && !text.includes('processed_post_ids')) {
    return false;
  }

  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let blockStart = -1;
  let foundCompleteTargetBlock = false;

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
        blockStart = i;
      }
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && blockStart !== -1) {
          const block = text.slice(blockStart, i + 1);
          if (block.includes('"processed_post_ids"')) {
            foundCompleteTargetBlock = true;
          }
          blockStart = -1;
        }
      } else {
        return false;
      }
    }
  }

  return foundCompleteTargetBlock && depth === 0 && !inString;
}

function isLikelyCompleteAnalysisJson(snap: ResponseSnapshot): boolean {
  const candidate = snap.preferredCodeText ?? snap.latestText;
  return hasBalancedAnalysisJsonObject(candidate);
}

async function checkPromptSubmitted(
  page: Page,
  baseline: SubmissionBaseline
): Promise<SubmissionCheckState> {
  const currentUrl = page.url();
  let snap: ResponseSnapshot;
  let domMetrics: DomSubmissionMetrics;

  try {
    [snap, domMetrics] = await Promise.all([
      readResponseSnapshot(page),
      readDomSubmissionMetrics(page),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !page.isClosed() &&
      /Execution context was destroyed|Cannot find context|navigating/i.test(msg)
    ) {
      return {
        submitted: false,
        reason: null,
        editorWiped: false,
        editorFound: false,
        editorLength: 0,
        isStopVisible: false,
        responseCount: 0,
        userQueryCount: 0,
        currentUrl: page.url(),
      };
    }
    throw err;
  }

  let submitted = false;
  let reason: string | null = null;

  if (snap.isStopVisible) {
    submitted = true;
    reason = 'stop-button-visible';
  } else if (snap.responseCount > baseline.initialResponseCount) {
    submitted = true;
    reason = 'model-response-added';
  } else if (domMetrics.userQueryCount > baseline.initialUserQueryCount) {
    submitted = true;
    reason = 'user-query-added';
  } else if (hasTransitionedToChatSessionUrl(baseline.initialUrl, currentUrl)) {
    submitted = true;
    reason = 'chat-url-created';
  }

  const editorWiped =
    domMetrics.editorFound && domMetrics.editorLength < baseline.shrinkThreshold && !submitted;

  return {
    submitted,
    reason,
    editorWiped,
    editorFound: domMetrics.editorFound,
    editorLength: domMetrics.editorLength,
    isStopVisible: snap.isStopVisible,
    responseCount: snap.responseCount,
    userQueryCount: domMetrics.userQueryCount,
    currentUrl,
  };
}

async function waitForSubmissionConfirmation(
  page: Page,
  baseline: SubmissionBaseline,
  windowMs: number
): Promise<SubmissionCheckState> {
  const deadline = Date.now() + windowMs;
  let lastState = await checkPromptSubmitted(page, baseline);
  if (lastState.submitted) {
    return lastState;
  }

  while (Date.now() < deadline) {
    await sleep(250);
    lastState = await checkPromptSubmitted(page, baseline);
    if (lastState.submitted) {
      return lastState;
    }
  }

  return lastState;
}

async function collectInputAreaButtonDiagnostics(page: Page): Promise<string[]> {
  try {
    return await page.evaluate(
      ({ editorSelectors }) => {
        let editorEl: HTMLElement | null = null;
        for (const sel of editorSelectors) {
          const nodes = document.querySelectorAll(sel);
          for (const node of Array.from(nodes)) {
            const htmlEl = node as HTMLElement;
            const rect = htmlEl.getBoundingClientRect();
            const style = window.getComputedStyle(htmlEl);
            if (
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== 'hidden' &&
              style.display !== 'none'
            ) {
              editorEl = htmlEl;
              break;
            }
          }
          if (editorEl) break;
        }

        let scopeRoot: ParentNode = document.body;
        if (editorEl) {
          const namedContainer = editorEl.closest(
            '.input-area-container, input-container, .text-input-field, form, footer'
          );
          if (namedContainer && namedContainer.querySelectorAll('button, [role="button"]').length > 0) {
            scopeRoot = namedContainer;
          } else {
            let parent: HTMLElement | null = editorEl.parentElement;
            for (let depth = 0; depth < 5 && parent; depth += 1) {
              if (parent.querySelectorAll('button, [role="button"]').length > 0) {
                scopeRoot = parent;
                break;
              }
              parent = parent.parentElement;
            }
          }
        }

        let candidates = Array.from(scopeRoot.querySelectorAll('button, [role="button"]'));
        const diagnostics: string[] = [];

        for (let pass = 0; pass < 2; pass += 1) {
          for (const node of candidates) {
            const btn = node as HTMLButtonElement;
            const rect = btn.getBoundingClientRect();
            const style = window.getComputedStyle(btn);
            if (
              rect.width <= 0 ||
              rect.height <= 0 ||
              style.visibility === 'hidden' ||
              style.display === 'none'
            ) {
              continue;
            }
            const ariaLabel = (btn.getAttribute('aria-label') || '').trim() || '(none)';
            const cls = (btn.className && typeof btn.className === 'string'
              ? btn.className.trim().replace(/\s+/g, '.')
              : '') || '(none)';
            const disabled = Boolean(btn.disabled);
            const ariaDisabled = (btn.getAttribute('aria-disabled') || '').trim() || '(none)';
            const testId = (btn.getAttribute('data-test-id') || '').trim() || '(none)';
            diagnostics.push(
              `aria-label="${ariaLabel}" class="${cls}" disabled=${disabled} aria-disabled="${ariaDisabled}" data-test-id="${testId}"`
            );
            if (diagnostics.length >= 10) {
              break;
            }
          }
          if (diagnostics.length > 0 || scopeRoot === document.body) {
            break;
          }
          scopeRoot = document.body;
          candidates = Array.from(document.body.querySelectorAll('button, [role="button"]'));
        }

        return diagnostics;
      },
      { editorSelectors: [...EDITOR_SELECTORS] }
    );
  } catch {
    return [];
  }
}

interface SubmitPromptOptions {
  promptText: string;
  initialResponseCount: number;
  initialUserQueryCount: number;
  initialUrl: string;
  expectedPromptLength: number;
  log: (msg: string, level?: LogLevel, meta?: Record<string, unknown>) => void;
}

async function submitPromptWithVerification(
  page: Page,
  editor: Locator,
  options: SubmitPromptOptions
): Promise<void> {
  const {
    promptText,
    initialResponseCount,
    initialUserQueryCount,
    initialUrl,
    expectedPromptLength,
    log,
  } = options;
  const baseline: SubmissionBaseline = {
    initialResponseCount,
    initialUserQueryCount,
    initialUrl,
    shrinkThreshold:
      expectedPromptLength >= 100
        ? 50
        : Math.max(1, Math.floor(expectedPromptLength * 0.25)),
  };

  let currentEditor = editor;

  const ensureEditorPopulated = async (
    attemptLabel: string
  ): Promise<{ alreadySubmitted: boolean; reinserted: boolean; state: SubmissionCheckState }> => {
    const state = await checkPromptSubmitted(page, baseline);
    if (state.submitted) {
      log(
        `[${attemptLabel}] Prompt sudah terverifikasi terkirim (${state.reason}, sisa editor=${state.editorLength} kar).`,
        'info',
        { reason: state.reason, editorLength: state.editorLength }
      );
      return { alreadySubmitted: true, reinserted: false, state };
    }

    if (state.editorWiped || !state.editorFound || state.editorLength < baseline.shrinkThreshold) {
      log(
        `[${attemptLabel}] Editor terdeteksi ter-reset/kosong (${state.editorLength} kar, editorWiped=${state.editorWiped}) akibat reload/hydration Gemini Web. Menunggu editor siap dan menyuntikkan ulang prompt...`,
        'warn',
        { editorWiped: state.editorWiped, editorFound: state.editorFound, editorLength: state.editorLength }
      );
      currentEditor = await waitForAuthenticatedEditor(page);
      const [postSnap, postDom] = await Promise.all([
        readResponseSnapshot(page),
        readDomSubmissionMetrics(page),
      ]);
      baseline.initialResponseCount = Math.min(baseline.initialResponseCount, postSnap.responseCount);
      baseline.initialUserQueryCount = Math.min(
        baseline.initialUserQueryCount,
        postDom.userQueryCount
      );
      await insertPromptInstantly(currentEditor, promptText);
      return { alreadySubmitted: false, reinserted: true, state };
    }

    return { alreadySubmitted: false, reinserted: false, state };
  };

  // Percobaan 1: Pastikan editor tidak ter-reset oleh reload/hydration, tunggu tombol kirim aktif, lalu klik
  const prep1 = await ensureEditorPopulated('Percobaan 1/3');
  if (prep1.alreadySubmitted) {
    return;
  }

  let activeBtn1 = await waitForActiveSendButton(page, SEND_BUTTON_READY_TIMEOUT_MS);
  if (!activeBtn1) {
    const midPrep1 = await ensureEditorPopulated('Percobaan 1/3');
    if (midPrep1.alreadySubmitted) {
      return;
    }
    if (midPrep1.reinserted) {
      activeBtn1 = await waitForActiveSendButton(page, SEND_BUTTON_READY_TIMEOUT_MS);
    }
  } else {
    const preClickPrep1 = await ensureEditorPopulated('Percobaan 1/3');
    if (preClickPrep1.alreadySubmitted) {
      return;
    }
    if (preClickPrep1.reinserted) {
      activeBtn1 = await waitForActiveSendButton(page, SEND_BUTTON_READY_TIMEOUT_MS);
    }
  }

  if (activeBtn1) {
    log(
      `[Percobaan 1/3] Mengklik tombol kirim Gemini Web (${activeBtn1.selector})...`,
      'info',
      { attempt: 1, selector: activeBtn1.selector }
    );
    try {
      await activeBtn1.button.click({ timeout: 5_000 });
    } catch (clickErr) {
      const msg = clickErr instanceof Error ? clickErr.message : String(clickErr);
      log(
        `[Percobaan 1/3] Peringatan saat klik tombol kirim (${activeBtn1.selector}): ${msg}`,
        'warn',
        { attempt: 1, selector: activeBtn1.selector }
      );
    }
    const check1 = await waitForSubmissionConfirmation(page, baseline, SUBMIT_VERIFY_WINDOW_MS);
    if (check1.submitted) {
      log(
        `Prompt terverifikasi terkirim pada percobaan 1 (${check1.reason}, sisa editor=${check1.editorLength} kar).`,
        'info',
        { attempt: 1, reason: check1.reason, editorLength: check1.editorLength }
      );
      return;
    }
    log(
      `[Percobaan 1/3] Prompt belum terdeteksi terkirim setelah klik (${activeBtn1.selector}), sisa editor=${check1.editorLength} kar, editorWiped=${check1.editorWiped}. Lanjut ke percobaan 2...`,
      'warn',
      {
        attempt: 1,
        selector: activeBtn1.selector,
        editorLength: check1.editorLength,
        editorWiped: check1.editorWiped,
      }
    );
  } else {
    log(
      `[Percobaan 1/3] Tombol kirim aktif (aria-disabled!="true") belum ditemukan dalam ${Math.round(
        SEND_BUTTON_READY_TIMEOUT_MS / 1000
      )} detik. Lanjut ke percobaan 2...`,
      'warn',
      { attempt: 1 }
    );
  }

  // Percobaan 2: Cek editorWiped (re-insert jika ter-reset), atau fokus ulang & picu event input, lalu klik ulang / fallback Enter
  const prep2 = await ensureEditorPopulated('Percobaan 2/3');
  if (prep2.alreadySubmitted) {
    return;
  }

  const editor2 = (await findFirstVisibleLocator(page, EDITOR_SELECTORS)) ?? currentEditor;
  if (!prep2.reinserted) {
    try {
      await editor2.click({ timeout: 3_000 });
    } catch {
      // Ignore click error if editor is already focused or overlaid
    }
    await editor2
      .evaluate((el) => {
        const htmlEl = el as HTMLElement;
        htmlEl.focus();
        htmlEl.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            cancelable: true,
            inputType: 'insertText',
          })
        );
        htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      })
      .catch(() => {
        // Ignore transient detachment
      });
    await sleep(POST_INSERT_SETTLE_MS);
  }

  const activeBtn2 = await waitForActiveSendButton(
    page,
    prep2.reinserted ? SEND_BUTTON_READY_TIMEOUT_MS : 2_500
  );
  if (activeBtn2) {
    log(
      `[Percobaan 2/3] ${prep2.reinserted ? 'Prompt disuntikkan ulang' : 'Fokus ulang & event input dipicu'}; mengklik ulang tombol kirim (${activeBtn2.selector})...`,
      'info',
      { attempt: 2, selector: activeBtn2.selector, reinserted: prep2.reinserted }
    );
    try {
      await activeBtn2.button.click({ timeout: 5_000 });
    } catch (clickErr) {
      const msg = clickErr instanceof Error ? clickErr.message : String(clickErr);
      log(
        `[Percobaan 2/3] Peringatan saat klik tombol kirim (${activeBtn2.selector}): ${msg}`,
        'warn',
        { attempt: 2, selector: activeBtn2.selector }
      );
    }
  } else {
    log(
      '[Percobaan 2/3] Tombol kirim aktif tidak ditemukan setelah fokus ulang; mencoba fallback tekan Enter...',
      'warn',
      { attempt: 2, fallback: 'Enter' }
    );
    await editor2.focus().catch(() => {});
    await editor2.press('Enter').catch(() => {});
  }

  const check2 = await waitForSubmissionConfirmation(page, baseline, SUBMIT_VERIFY_WINDOW_MS);
  if (check2.submitted) {
    log(
      `Prompt terverifikasi terkirim pada percobaan 2 (${check2.reason}, sisa editor=${check2.editorLength} kar).`,
      'info',
      { attempt: 2, reason: check2.reason, editorLength: check2.editorLength }
    );
    return;
  }

  log(
    `[Percobaan 2/3] Prompt masih belum terkirim (sisa editor=${check2.editorLength} kar, editorWiped=${check2.editorWiped}). Lanjut ke percobaan 3...`,
    'warn',
    { attempt: 2, editorLength: check2.editorLength, editorWiped: check2.editorWiped }
  );

  // Percobaan 3: Cek editorWiped (re-insert jika ter-reset), lalu klik tombol aktif atau tekan Enter / Control+Enter
  const prep3 = await ensureEditorPopulated('Percobaan 3/3');
  if (prep3.alreadySubmitted) {
    return;
  }

  const editor3 = (await findFirstVisibleLocator(page, EDITOR_SELECTORS)) ?? currentEditor;
  if (prep3.reinserted) {
    const activeBtn3 = await waitForActiveSendButton(page, 2_500);
    if (activeBtn3) {
      log(
        `[Percobaan 3/3] Prompt disuntikkan ulang; mengklik tombol kirim (${activeBtn3.selector})...`,
        'info',
        { attempt: 3, selector: activeBtn3.selector, reinserted: true }
      );
      await activeBtn3.button.click({ timeout: 5_000 }).catch(() => {});
      const check3Btn = await waitForSubmissionConfirmation(page, baseline, SUBMIT_VERIFY_WINDOW_MS);
      if (check3Btn.submitted) {
        log(
          `Prompt terverifikasi terkirim pada percobaan 3 (${check3Btn.reason}, sisa editor=${check3Btn.editorLength} kar).`,
          'info',
          { attempt: 3, reason: check3Btn.reason, editorLength: check3Btn.editorLength }
        );
        return;
      }
    }
  }

  await editor3.click({ timeout: 3_000 }).catch(() => {});
  await editor3.focus().catch(() => {});
  log('[Percobaan 3/3] Fokus ke editor dan menekan Enter untuk mengirim prompt...', 'warn', {
    attempt: 3,
    key: 'Enter',
  });
  await editor3.press('Enter').catch(() => {});

  const check3Enter = await waitForSubmissionConfirmation(page, baseline, 1_200);
  if (check3Enter.submitted) {
    log(
      `Prompt terverifikasi terkirim pada percobaan 3 via Enter (${check3Enter.reason}, sisa editor=${check3Enter.editorLength} kar).`,
      'info',
      { attempt: 3, key: 'Enter', reason: check3Enter.reason, editorLength: check3Enter.editorLength }
    );
    return;
  }

  log(
    '[Percobaan 3/3] Enter belum mengirim prompt (kemungkinan hanya menambah baris baru); mencoba Control+Enter...',
    'warn',
    { attempt: 3, key: 'Control+Enter' }
  );
  await editor3.focus().catch(() => {});
  await editor3.press('Control+Enter').catch(() => {});

  const check3CtrlEnter = await waitForSubmissionConfirmation(
    page,
    baseline,
    SUBMIT_VERIFY_WINDOW_MS
  );
  if (check3CtrlEnter.submitted) {
    log(
      `Prompt terverifikasi terkirim pada percobaan 3 via Control+Enter (${check3CtrlEnter.reason}, sisa editor=${check3CtrlEnter.editorLength} kar).`,
      'info',
      {
        attempt: 3,
        key: 'Control+Enter',
        reason: check3CtrlEnter.reason,
        editorLength: check3CtrlEnter.editorLength,
      }
    );
    return;
  }

  // Fail-Fast Diagnostik: pantau ~5 detik terakhir sebelum langsung lempar error informatif
  const finalCheck = await waitForSubmissionConfirmation(
    page,
    baseline,
    SUBMIT_FAIL_FAST_GRACE_MS
  );
  if (finalCheck.submitted) {
    log(
      `Prompt terverifikasi terkirim pada jendela pemantauan akhir (${finalCheck.reason}, sisa editor=${finalCheck.editorLength} kar).`,
      'info',
      { reason: finalCheck.reason, editorLength: finalCheck.editorLength }
    );
    return;
  }

  const buttonDiagnostics = await collectInputAreaButtonDiagnostics(page);
  const diagSummary =
    buttonDiagnostics.length > 0 ? buttonDiagnostics.join(' | ') : '(tidak ada tombol terlihat)';

  log(
    `Diagnostik gagal submit Gemini Web — sisa teks editor=${finalCheck.editorLength} kar, stopButton=${finalCheck.isStopVisible}, responseCount=${finalCheck.responseCount}, userQueryCount=${finalCheck.userQueryCount}. Tombol terlihat di sekitar input: [${diagSummary}]`,
    'error',
    {
      editorLength: finalCheck.editorLength,
      isStopVisible: finalCheck.isStopVisible,
      responseCount: finalCheck.responseCount,
      userQueryCount: finalCheck.userQueryCount,
      visibleButtons: buttonDiagnostics,
    }
  );

  throw new Error(
    `Gagal mengirim prompt ke Gemini Web setelah 3 percobaan (teks masih tertinggal di editor: ${finalCheck.editorLength} karakter, stopButton=${finalCheck.isStopVisible}, responseCount=${finalCheck.responseCount}). Kemungkinan selector tombol kirim berubah atau tombol tetap nonaktif. Tombol terlihat di sekitar input: [${diagSummary}].`
  );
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
  let loggedIncompleteGrace = false;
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
      loggedIncompleteGrace = false;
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
        loggedIncompleteGrace = false;
      } else {
        if (stableSince === null) {
          stableSince = now;
        }
        const stableElapsedMs = now - stableSince;
        if (stableElapsedMs >= stabilityMs) {
          const jsonComplete = isLikelyCompleteAnalysisJson(snap);
          const refusalCheck = jsonComplete
            ? { isRefusal: false, preview: '', reason: null }
            : detectGeminiRefusalResponse(snap.latestText);
          const maxEffectiveStabilityMs = stabilityMs + INCOMPLETE_JSON_EXTRA_GRACE_MS;

          if (
            !jsonComplete &&
            !refusalCheck.isRefusal &&
            stableElapsedMs < maxEffectiveStabilityMs
          ) {
            if (!loggedIncompleteGrace) {
              loggedIncompleteGrace = true;
              log(
                `Respons Gemini stabil ${Math.round(
                  stabilityMs / 1000
                )}s namun JSON belum tampak utuh (${lastLength} kar); memperpanjang pemantauan hingga +${Math.round(
                  INCOMPLETE_JSON_EXTRA_GRACE_MS / 1000
                )}s untuk toleransi jeda/RTO streaming...`,
                'warn',
                { responseLength: lastLength, extraGraceMs: INCOMPLETE_JSON_EXTRA_GRACE_MS }
              );
            }
          } else {
            if (refusalCheck.isRefusal) {
              log(
                `Respons Gemini stabil (${lastLength} karakter, ${(
                  (now - startedAt) /
                  1000
                ).toFixed(1)}s) tanpa output JSON (terdeteksi non-JSON/${refusalCheck.reason}); melewati grace period +${Math.round(
                  INCOMPLETE_JSON_EXTRA_GRACE_MS / 1000
                )}s.`,
                'warn',
                {
                  responseLength: lastLength,
                  jsonComplete: false,
                  isRefusal: true,
                  refusalReason: refusalCheck.reason,
                }
              );
            } else {
              log(
                `Respons Gemini selesai dan stabil (${lastLength} karakter, ${(
                  (now - startedAt) /
                  1000
                ).toFixed(1)}s).`,
                'success',
                { responseLength: lastLength, jsonComplete }
              );
            }
            if (snap.preferredCodeText) {
              return `\`\`\`json\n${snap.preferredCodeText}\n\`\`\``;
            }
            return snap.latestText;
          }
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
        await withNetworkRetry(
          () => page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }),
          {
            label: 'gemini-goto',
            maxRetries: 2,
            baseDelayMs: options?.retryBaseDelayMs ?? 2_000,
            onRetry: (attempt, maxRetries, delayMs, err) => {
              const msg = err instanceof Error ? err.message : String(err);
              log(
                `Navigasi Gemini Web mengalami gangguan jaringan/RTO (${msg}). Mencoba ulang (${attempt}/${maxRetries}) dalam ${Math.round(
                  delayMs / 1000
                )}s...`,
                'warn',
                { attempt, maxRetries, delayMs }
              );
            },
          }
        );

        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});

        log('Memeriksa status login sesi Gemini Web...', 'info');
        await waitForAuthenticatedEditor(page);
        await sleep(EDITOR_HYDRATION_SETTLE_MS);
        const editor = await waitForAuthenticatedEditor(page);
        log('Sesi Gemini Web terverifikasi dan editor chat siap.', 'info');

        const initialSnapshot = await readResponseSnapshot(page);
        const initialDomMetrics = await readDomSubmissionMetrics(page);
        const initialUrl = page.url();
        log(
          `Memasukkan prompt (${promptResult.prompt.length} karakter) secara instan ke editor...`,
          'info'
        );
        await insertPromptInstantly(editor, promptResult.prompt);

        log('Mengirim prompt ke Gemini Web dengan verifikasi status terkirim...', 'info');
        await submitPromptWithVerification(page, editor, {
          promptText: promptResult.prompt,
          initialResponseCount: initialSnapshot.responseCount,
          initialUserQueryCount: initialDomMetrics.userQueryCount,
          initialUrl,
          expectedPromptLength: promptResult.prompt.length,
          log,
        });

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

        const refusalDetection = detectGeminiRefusalResponse(rawResponseText);
        if (refusalDetection.isRefusal) {
          const refusalReason = refusalDetection.reason ?? 'explicit-ai-refusal';
          const formattedBatchIds = formatBatchPostIds(promptResult.postIds);
          const refusalMsg = `Gemini Web menolak atau membalas teks non-JSON (${rawResponseText.length.toLocaleString(
            'id-ID'
          )} karakter, reason=${refusalReason}): "${refusalDetection.preview}". ID batch: [${formattedBatchIds}]. Saran: turunkan batchSize ke 15–20, cek komentar pending di tab Raw Posts, atau gunakan Mode Fallback Manual / High Thinking.`;
          log(refusalMsg, 'error', {
            code: 'GEMINI_REFUSAL',
            reason: refusalReason,
            responseLength: rawResponseText.length,
            responsePreview: refusalDetection.preview,
            postCount: promptResult.postCount,
            postIds: promptResult.postIds,
            promptLength: promptResult.prompt.length,
          });
          throw new GeminiRefusalError(
            refusalMsg,
            refusalDetection.preview,
            refusalReason,
            promptResult.postIds
          );
        }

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
                postIds: promptResult.postIds,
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
