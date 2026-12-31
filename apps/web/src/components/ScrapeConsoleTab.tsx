import { useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  ClipboardCopy,
  FileJson,
  Lock,
  Play,
  Radar,
  ShieldAlert,
  Sparkles,
  Upload,
} from 'lucide-react';
import type { DisplayLogItem, SseConnectionState } from '../hooks/useLiveLogs';
import {
  ApiError,
  generateAnalysisPrompt,
  importAnalysisJson,
  runGeminiAnalyze,
  runScrapeJob,
  type AnalysisImportIssue,
  type AnalyzeStatusPayload,
  type ImportAnalysisSummary,
  type PlayStoreSort,
  type SchedulerStatePayload,
  type SocialLoginPlatform,
  type SocialPlatform,
  type SocialStatusPayload,
  type ThreadsSort,
  type XSort,
  type XTimeFilter,
} from '../lib/api';
import { LiveLogsPanel } from './LiveLogsPanel';
import { SchedulerPanel } from './SchedulerPanel';
import { NeoBadge, NeoButton, NeoCard, NeoToggle } from './ui';

export interface ScrapeConsoleTabProps {
  analyzeStatus: AnalyzeStatusPayload | null;
  socialStatus: SocialStatusPayload | null;
  schedulerState: SchedulerStatePayload | null;
  logs: DisplayLogItem[];
  sseState: SseConnectionState;
  onClearLogs: () => void;
  onRefreshData: () => void;
  onSchedulerUpdated: (nextState: SchedulerStatePayload) => void;
}

type ScraperSource = 'playstore' | 'reddit' | SocialPlatform;

const SOCIAL_MAX_ITEMS_CAP = 50;
const GEMINI_MIN_BATCH = 10;
const GEMINI_DEFAULT_BATCH = 35;
const GEMINI_MAX_BATCH = 60;

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }

  const previousFocus = document.activeElement as HTMLElement | null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

export function ScrapeConsoleTab({
  analyzeStatus,
  socialStatus,
  schedulerState,
  logs,
  sseState,
  onClearLogs,
  onRefreshData,
  onSchedulerUpdated,
}: ScrapeConsoleTabProps) {
  // Scraper Form state
  const [source, setSource] = useState<ScraperSource>('playstore');
  const [psTarget, setPsTarget] = useState('');
  const [psMode, setPsMode] = useState<'auto' | 'appId' | 'search'>('auto');
  const [psSort, setPsSort] = useState<PlayStoreSort>('newest');
  const [minRating, setMinRating] = useState(1);
  const [maxRating, setMaxRating] = useState(3);
  const [psLang, setPsLang] = useState('id');
  const [psCountry, setPsCountry] = useState('id');
  const [redditSubreddits, setRedditSubreddits] = useState('indonesia,androidapps,apps,saas');
  const [redditKeywords, setRedditKeywords] = useState('');
  const [redditSort, setRedditSort] = useState<'new' | 'relevance' | 'top' | 'hot' | 'comments'>('new');
  const [redditTime, setRedditTime] = useState<'hour' | 'day' | 'week' | 'month' | 'year' | 'all'>('year');
  const [redditHeadless, setRedditHeadless] = useState(true);
  const [socialKeyword, setSocialKeyword] = useState('');
  const [threadsSort, setThreadsSort] = useState<ThreadsSort>('recent');
  const [xSort, setXSort] = useState<XSort>('latest');
  const [xTimeFilter, setXTimeFilter] = useState<XTimeFilter>('all');
  const [socialHeadless, setSocialHeadless] = useState(true);
  const [copiedSocialCmd, setCopiedSocialCmd] = useState<SocialLoginPlatform | null>(null);
  const [maxItems, setMaxItems] = useState(50);
  const [skipExisting, setSkipExisting] = useState(true);
  const [earlyStopOnDuplicates, setEarlyStopOnDuplicates] = useState(false);

  const [scraping, setScraping] = useState(false);
  const [scrapeFeedback, setScrapeFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Gemini Web AI Analyzer state
  const [batchSize, setBatchSize] = useState(GEMINI_DEFAULT_BATCH);
  const [headless, setHeadless] = useState(true);
  const [runningGemini, setRunningGemini] = useState(false);
  const [geminiFeedback, setGeminiFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [copiedLoginCmd, setCopiedLoginCmd] = useState(false);

  // Manual Fallback state
  const [manualOpen, setManualOpen] = useState(false);
  const [copyingPrompt, setCopyingPrompt] = useState(false);
  const [promptFeedback, setPromptFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [lastGeneratedPrompt, setLastGeneratedPrompt] = useState<string>('');
  const [manualJson, setManualJson] = useState('');
  const [importingJson, setImportingJson] = useState(false);
  const [importSuccess, setImportSuccess] = useState<ImportAnalysisSummary | null>(null);
  const [importError, setImportError] = useState<{
    message: string;
    code?: string;
    issues?: AnalysisImportIssue[];
  } | null>(null);

  const pendingPosts = analyzeStatus?.pendingPosts ?? 0;
  const profileReady = Boolean(analyzeStatus?.geminiProfile.initialized);
  const profileExists = Boolean(analyzeStatus?.geminiProfile.exists);
  const browserLocked = Boolean(
    analyzeStatus?.browserLock.locked || socialStatus?.browserLock.locked
  );
  const isSocialSource = source === 'threads' || source === 'x';
  const socialCap = socialStatus?.maxItemsCap ?? SOCIAL_MAX_ITEMS_CAP;
  const threadsProfile = socialStatus?.profiles?.threads ?? socialStatus?.threads ?? null;
  const xProfile = socialStatus?.profiles?.x ?? socialStatus?.x ?? null;
  const redditProfile = socialStatus?.profiles?.reddit ?? socialStatus?.reddit ?? null;
  const redditReady = Boolean(redditProfile?.initialized);
  const activeSocialProfile = source === 'threads' ? threadsProfile : source === 'x' ? xProfile : null;
  const activeSortValue =
    source === 'playstore'
      ? psSort
      : source === 'reddit'
        ? redditSort
        : source === 'threads'
          ? threadsSort
          : xSort;
  const isChronologicalSort =
    (source === 'playstore' && psSort === 'newest') ||
    (source === 'reddit' && redditSort === 'new') ||
    (source === 'threads' && threadsSort === 'recent') ||
    (source === 'x' && xSort === 'latest');

  const handleSelectSource = (nextSource: ScraperSource) => {
    setSource(nextSource);
    setScrapeFeedback(null);
    if (nextSource === 'threads' || nextSource === 'x') {
      setMaxItems((prev) => Math.max(1, Math.min(socialCap, prev || 30)));
    }
  };

  const handleCopySocialLoginCommand = async (platform: SocialLoginPlatform) => {
    const cmd = `npm run login:social -- --platform=${platform}`;
    const ok = await copyTextWithFallback(cmd);
    if (ok) {
      setCopiedSocialCmd(platform);
      setTimeout(() => {
        setCopiedSocialCmd((current) => (current === platform ? null : current));
      }, 2000);
    }
  };

  const handleScrapeSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setScrapeFeedback(null);

    if (source === 'playstore') {
      if (!psTarget.trim()) {
        setScrapeFeedback({
          type: 'error',
          message: 'Masukkan App ID, URL Play Store, atau kata kunci pencarian terlebih dahulu.',
        });
        return;
      }
      if (minRating > maxRating) {
        setScrapeFeedback({
          type: 'error',
          message: 'Min Rating tidak boleh lebih besar dari Max Rating.',
        });
        return;
      }
    } else if (source === 'threads' || source === 'x') {
      if (!socialKeyword.trim()) {
        setScrapeFeedback({
          type: 'error',
          message: `Masukkan keyword pencarian untuk ${source === 'threads' ? 'Threads' : 'X'} terlebih dahulu.`,
        });
        return;
      }
    } else if (!redditSubreddits.trim() && !redditKeywords.trim()) {
      setScrapeFeedback({
        type: 'error',
        message: 'Isi minimal satu Subreddit atau Keyword keluhan untuk Reddit.',
      });
      return;
    }

    setScraping(true);
    try {
      const clampedSocialMax = Math.max(1, Math.min(socialCap, Math.trunc(maxItems) || 30));
      const effectiveEarlyStop = skipExisting && isChronologicalSort ? earlyStopOnDuplicates : false;
      const payload =
        source === 'playstore'
          ? {
              source: 'playstore' as const,
              target: psTarget.trim(),
              mode: psMode,
              sort: psSort,
              minRating,
              maxRating,
              lang: psLang,
              country: psCountry,
              maxItems,
              skipExisting,
              earlyStopOnDuplicates: effectiveEarlyStop,
            }
          : source === 'threads'
            ? {
                source: 'threads' as const,
                keyword: socialKeyword.trim(),
                sort: threadsSort,
                maxItems: clampedSocialMax,
                headless: socialHeadless,
                skipExisting,
                earlyStopOnDuplicates: effectiveEarlyStop,
              }
            : source === 'x'
              ? {
                  source: 'x' as const,
                  keyword: socialKeyword.trim(),
                  sort: xSort,
                  timeFilter: xTimeFilter,
                  maxItems: clampedSocialMax,
                  headless: socialHeadless,
                  skipExisting,
                  earlyStopOnDuplicates: effectiveEarlyStop,
                }
              : {
                  source: 'reddit' as const,
                  subreddits: redditSubreddits.trim() || undefined,
                  keywords: redditKeywords.trim() || undefined,
                  sort: redditSort,
                  timeFilter: redditTime,
                  maxItems,
                  headless: redditHeadless,
                  skipExisting,
                  earlyStopOnDuplicates: effectiveEarlyStop,
                };

      const res = await runScrapeJob(payload);
      setScrapeFeedback({
        type: 'success',
        message: `Job #${res.jobId} (${source}) dimulai di background. Pantau progres di panel Live Logs.`,
      });
    } catch (err) {
      setScrapeFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Gagal menjalankan scraper',
      });
    } finally {
      setScraping(false);
    }
  };

  const handleRunGemini = async () => {
    setGeminiFeedback(null);
    const clampedBatch = Math.max(
      GEMINI_MIN_BATCH,
      Math.min(GEMINI_MAX_BATCH, Math.trunc(batchSize) || GEMINI_DEFAULT_BATCH)
    );
    setBatchSize(clampedBatch);
    setRunningGemini(true);

    try {
      const res = await runGeminiAnalyze({ limit: clampedBatch, headless });
      setGeminiFeedback({
        type: 'success',
        message: `Job Gemini Web #${res.jobId} dimulai (batch ${res.limit} post, headless=${String(
          res.headless
        )}). Pantau Live Logs di kanan.`,
      });
      onRefreshData();
    } catch (err) {
      setGeminiFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Gagal memulai Gemini Web Analyzer',
      });
    } finally {
      setRunningGemini(false);
    }
  };

  const handleCopyPrompt = async () => {
    setPromptFeedback(null);
    setCopyingPrompt(true);
    const clampedBatch = Math.max(
      GEMINI_MIN_BATCH,
      Math.min(GEMINI_MAX_BATCH, Math.trunc(batchSize) || GEMINI_DEFAULT_BATCH)
    );
    setBatchSize(clampedBatch);

    try {
      const res = await generateAnalysisPrompt(clampedBatch);
      const { prompt, postCount } = res.data;
      setLastGeneratedPrompt(prompt);
      const copied = await copyTextWithFallback(prompt);
      setPromptFeedback({
        type: 'success',
        message: copied
          ? `Prompt untuk ${postCount} post (${prompt.length.toLocaleString()} karakter) berhasil disalin ke Clipboard!`
          : `Prompt (${postCount} post) siap! Browser memblokir auto-copy; silakan salin manual dari kotak di bawah.`,
      });
    } catch (err) {
      setPromptFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Gagal membuat prompt analisis',
      });
    } finally {
      setCopyingPrompt(false);
    }
  };

  const handleImportJson = async () => {
    setImportError(null);
    setImportSuccess(null);

    if (!manualJson.trim()) {
      setImportError({
        code: 'EMPTY_INPUT',
        message: 'Tempelkan respons JSON dari Gemini terlebih dahulu sebelum mengimpor.',
      });
      return;
    }

    setImportingJson(true);
    try {
      const res = await importAnalysisJson(manualJson);
      setImportSuccess(res.data);
      setManualJson('');
      onRefreshData();
    } catch (err) {
      if (err instanceof ApiError) {
        setImportError({
          code: err.code,
          message: err.message,
          issues: err.issues,
        });
      } else {
        setImportError({
          message: err instanceof Error ? err.message : 'Gagal mengimpor JSON',
        });
      }
    } finally {
      setImportingJson(false);
    }
  };

  const handleCopyLoginCommand = async () => {
    const ok = await copyTextWithFallback('npm run login:gemini');
    if (ok) {
      setCopiedLoginCmd(true);
      setTimeout(() => setCopiedLoginCmd(false), 2000);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Column: Scraper Form + Gemini Web AI Analyzer */}
      <div className="space-y-6 lg:col-span-5">
        {/* Top Left: Scraper Form */}
        <NeoCard padding="md" accentTop="coral">
          <form onSubmit={(e) => void handleScrapeSubmit(e)} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#F07178] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]">
                  <Radar className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-[#F2EFE9]">Form Scraper</h2>
                  <p className="text-xs text-[#A6A4B0]">Kumpulkan keluhan mentah ke SQLite</p>
                </div>
              </div>
            </div>

            {/* Source Switcher */}
            <div className="grid grid-cols-2 gap-2 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-1.5">
              <button
                type="button"
                onClick={() => handleSelectSource('playstore')}
                aria-pressed={source === 'playstore'}
                className={`rounded-lg border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === 'playstore'
                    ? 'border-[#0B0B0F] bg-[#5ED3C6] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]'
                    : 'border-transparent text-[#A6A4B0] hover:bg-[#262630] hover:text-[#F2EFE9]'
                }`}
              >
                Google Play Store
              </button>
              <button
                type="button"
                onClick={() => handleSelectSource('reddit')}
                aria-pressed={source === 'reddit'}
                className={`rounded-lg border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === 'reddit'
                    ? 'border-[#0B0B0F] bg-[#F4D35E] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]'
                    : 'border-transparent text-[#A6A4B0] hover:bg-[#262630] hover:text-[#F2EFE9]'
                }`}
              >
                Reddit (.json)
              </button>
              <button
                type="button"
                onClick={() => handleSelectSource('threads')}
                aria-pressed={source === 'threads'}
                className={`rounded-lg border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === 'threads'
                    ? 'border-[#0B0B0F] bg-[#B49BF7] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]'
                    : 'border-transparent text-[#A6A4B0] hover:bg-[#262630] hover:text-[#F2EFE9]'
                }`}
              >
                Threads
              </button>
              <button
                type="button"
                onClick={() => handleSelectSource('x')}
                aria-pressed={source === 'x'}
                className={`rounded-lg border-2 px-3 py-2 text-xs font-bold transition-all ${
                  source === 'x'
                    ? 'border-[#0B0B0F] bg-[#F2B5C4] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]'
                    : 'border-transparent text-[#A6A4B0] hover:bg-[#262630] hover:text-[#F2EFE9]'
                }`}
              >
                X (Twitter)
              </button>
            </div>

            {source === 'playstore' ? (
              <div className="space-y-3.5">
                <div>
                  <label
                    htmlFor="ps-target"
                    className="mb-1.5 block text-xs font-bold text-[#F2EFE9]"
                  >
                    Keyword, App ID, atau URL Play Store
                  </label>
                  <input
                    id="ps-target"
                    type="text"
                    value={psTarget}
                    onChange={(e) => setPsTarget(e.target.value)}
                    placeholder="Contoh: com.whatsapp atau aplikasi kasir umkm"
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3.5 py-2.5 text-sm text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#F4D35E]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label
                      htmlFor="ps-mode"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Mode
                    </label>
                    <select
                      id="ps-mode"
                      value={psMode}
                      onChange={(e) => setPsMode(e.target.value as 'auto' | 'appId' | 'search')}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="auto">Auto</option>
                      <option value="appId">App ID</option>
                      <option value="search">Search</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="ps-sort"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Urutan Ulasan
                    </label>
                    <select
                      id="ps-sort"
                      value={psSort}
                      onChange={(e) => setPsSort(e.target.value as PlayStoreSort)}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="newest">Terbaru</option>
                      <option value="helpfulness">Paling Membantu (Relevan)</option>
                      <option value="rating">Berdasarkan Rating</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="ps-lang"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Bahasa
                    </label>
                    <select
                      id="ps-lang"
                      value={psLang}
                      onChange={(e) => setPsLang(e.target.value)}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="id">ID</option>
                      <option value="en">EN</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="ps-country"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Negara
                    </label>
                    <select
                      id="ps-country"
                      value={psCountry}
                      onChange={(e) => setPsCountry(e.target.value)}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="id">ID</option>
                      <option value="us">US</option>
                    </select>
                  </div>
                </div>

                {/* Rating Filter */}
                <div className="space-y-2 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-[#F2EFE9]">Filter Rating Bintang</span>
                    <div className="flex items-center gap-1.5">
                      <NeoBadge
                        size="xs"
                        variant={minRating === 1 && maxRating === 3 ? 'yellow' : 'muted'}
                        elevated={false}
                        onClick={() => {
                          setMinRating(1);
                          setMaxRating(3);
                        }}
                      >
                        ★ 1–3
                      </NeoBadge>
                      <NeoBadge
                        size="xs"
                        variant={minRating === 1 && maxRating === 2 ? 'coral' : 'muted'}
                        elevated={false}
                        onClick={() => {
                          setMinRating(1);
                          setMaxRating(2);
                        }}
                      >
                        ★ 1–2
                      </NeoBadge>
                      <NeoBadge
                        size="xs"
                        variant={minRating === 1 && maxRating === 5 ? 'mint' : 'muted'}
                        elevated={false}
                        onClick={() => {
                          setMinRating(1);
                          setMaxRating(5);
                        }}
                      >
                        ★ 1–5
                      </NeoBadge>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="text-xs text-[#A6A4B0]">
                      <span className="mb-1 block font-semibold">Min Rating</span>
                      <select
                        value={minRating}
                        onChange={(e) => setMinRating(Number(e.target.value))}
                        aria-label="Min Rating"
                        className="w-full rounded-lg border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-1.5 font-mono text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                      >
                        {[1, 2, 3, 4, 5].map((r) => (
                          <option key={r} value={r}>
                            {r} ★
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-xs text-[#A6A4B0]">
                      <span className="mb-1 block font-semibold">Max Rating</span>
                      <select
                        value={maxRating}
                        onChange={(e) => setMaxRating(Number(e.target.value))}
                        aria-label="Max Rating"
                        className="w-full rounded-lg border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-1.5 font-mono text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                      >
                        {[1, 2, 3, 4, 5].map((r) => (
                          <option key={r} value={r}>
                            {r} ★
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              </div>
            ) : source === 'reddit' ? (
              <div className="space-y-3.5">
                {/* Optional Reddit Login Session Status Card */}
                <div
                  data-testid="social-status-reddit"
                  className="space-y-2 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="text-xs font-bold text-[#F2EFE9]">
                        Sesi Reddit (Opsional, untuk atasi 403/VPN)
                      </div>
                      <p className="mt-0.5 font-mono text-[10px] text-[#A6A4B0]">
                        {redditProfile?.path ?? 'browser-profile/reddit'}
                      </p>
                    </div>
                    {redditReady ? (
                      <NeoBadge
                        variant="mint"
                        size="xs"
                        elevated={false}
                        icon={<CheckCircle2 className="h-3 w-3" strokeWidth={2.5} />}
                      >
                        Profil Siap
                      </NeoBadge>
                    ) : (
                      <NeoBadge
                        variant="yellow"
                        size="xs"
                        elevated={false}
                        icon={<ShieldAlert className="h-3 w-3" strokeWidth={2.5} />}
                      >
                        Belum Login
                      </NeoBadge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262630] pt-2">
                    <code className="font-mono text-[11px] font-bold text-[#F4D35E]">
                      npm run login:social -- --platform=reddit
                    </code>
                    <NeoButton
                      type="button"
                      variant="surface"
                      size="sm"
                      onClick={() => void handleCopySocialLoginCommand('reddit')}
                      leftIcon={
                        copiedSocialCmd === 'reddit' ? (
                          <Check className="h-3.5 w-3.5 text-[#5ED3C6]" strokeWidth={2.5} />
                        ) : (
                          <ClipboardCopy className="h-3.5 w-3.5" strokeWidth={2.5} />
                        )
                      }
                    >
                      {copiedSocialCmd === 'reddit' ? 'Disalin' : 'Copy'}
                    </NeoButton>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="reddit-subs"
                    className="mb-1.5 block text-xs font-bold text-[#F2EFE9]"
                  >
                    Subreddits (pisahkan dengan koma)
                  </label>
                  <input
                    id="reddit-subs"
                    type="text"
                    value={redditSubreddits}
                    onChange={(e) => setRedditSubreddits(e.target.value)}
                    placeholder="indonesia,androidapps,apps,saas"
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3.5 py-2.5 font-mono text-xs text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#F4D35E]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="reddit-keywords"
                    className="mb-1.5 block text-xs font-bold text-[#F2EFE9]"
                  >
                    Keyword Keluhan / Query
                  </label>
                  <input
                    id="reddit-keywords"
                    type="text"
                    value={redditKeywords}
                    onChange={(e) => setRedditKeywords(e.target.value)}
                    placeholder="need an app, wish there was, aplikasi ribet"
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3.5 py-2.5 text-sm text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#F4D35E]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="text-xs font-bold text-[#A6A4B0]">
                    <span className="mb-1 block">Sort</span>
                    <select
                      value={redditSort}
                      onChange={(e) =>
                        setRedditSort(
                          e.target.value as 'new' | 'relevance' | 'top' | 'hot' | 'comments'
                        )
                      }
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="new">New</option>
                      <option value="relevance">Relevance</option>
                      <option value="top">Top</option>
                      <option value="hot">Hot</option>
                      <option value="comments">Comments</option>
                    </select>
                  </label>

                  <label className="text-xs font-bold text-[#A6A4B0]">
                    <span className="mb-1 block">Rentang Waktu</span>
                    <select
                      value={redditTime}
                      onChange={(e) =>
                        setRedditTime(
                          e.target.value as 'hour' | 'day' | 'week' | 'month' | 'year' | 'all'
                        )
                      }
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="year">1 Tahun</option>
                      <option value="month">1 Bulan</option>
                      <option value="week">1 Minggu</option>
                      <option value="all">Semua</option>
                    </select>
                  </label>
                </div>

                <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5">
                  <NeoToggle
                    id="reddit-headless"
                    checked={redditHeadless}
                    onChange={setRedditHeadless}
                    label="Headless Playwright"
                    description={
                      redditHeadless
                        ? 'Background (saat fallback browser aktif)'
                        : 'Tampilkan browser (saat fallback browser aktif)'
                    }
                    accent="mint"
                  />
                </div>
              </div>
            ) : null}

            {isSocialSource ? (
              <div className="space-y-3.5">
                {/* Session Status Indicators for Threads & X */}
                <div className="grid grid-cols-2 gap-2.5">
                  {(
                    [
                      { id: 'threads' as const, label: 'Sesi Threads', info: threadsProfile },
                      { id: 'x' as const, label: 'Sesi X', info: xProfile },
                    ] as const
                  ).map((item) => {
                    const ready = Boolean(item.info?.initialized);
                    const exists = Boolean(item.info?.exists);
                    const isSelected = source === item.id;

                    return (
                      <div
                        key={item.id}
                        data-testid={`social-status-${item.id}`}
                        className={`rounded-xl border-2 bg-[#15151A] p-2.5 ${
                          isSelected
                            ? item.id === 'threads'
                              ? 'border-[#B49BF7]'
                              : 'border-[#F2B5C4]'
                            : 'border-[#0B0B0F]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-[#A6A4B0]">
                            {item.label}
                          </span>
                        </div>
                        <div className="mt-1.5">
                          {ready ? (
                            <NeoBadge
                              variant="mint"
                              size="xs"
                              elevated={false}
                              icon={<CheckCircle2 className="h-3 w-3" strokeWidth={2.5} />}
                            >
                              Profil Siap
                            </NeoBadge>
                          ) : (
                            <NeoBadge
                              variant="yellow"
                              size="xs"
                              elevated={false}
                              icon={<ShieldAlert className="h-3 w-3" strokeWidth={2.5} />}
                            >
                              {exists ? 'Profil Kosong' : 'Belum Login'}
                            </NeoBadge>
                          )}
                        </div>
                        <p className="mt-1 truncate font-mono text-[10px] text-[#A6A4B0]">
                          {item.info?.path ?? `browser-profile/${item.id}`}
                        </p>
                      </div>
                    );
                  })}
                </div>

                {/* CLI Login Helper for Active Social Platform */}
                {!activeSocialProfile?.initialized ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5 text-xs">
                    <span className="text-[#A6A4B0]">
                      Login akun cadangan via CLI:{' '}
                      <code className="font-mono font-bold text-[#F4D35E]">
                        npm run login:social -- --platform={source}
                      </code>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopySocialLoginCommand(source)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#0B0B0F] bg-[#262630] px-2 py-1 text-[11px] font-bold text-[#F2EFE9] hover:text-[#F4D35E]"
                    >
                      {copiedSocialCmd === source ? (
                        <>
                          <Check className="h-3 w-3 text-[#5ED3C6]" aria-hidden="true" />
                          <span>Disalin</span>
                        </>
                      ) : (
                        <>
                          <ClipboardCopy className="h-3 w-3" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                ) : null}

                {/* Keyword Input */}
                <div>
                  <label
                    htmlFor="social-keyword"
                    className="mb-1.5 block text-xs font-bold text-[#F2EFE9]"
                  >
                    Keyword Keluhan ({source === 'threads' ? 'Threads' : 'X'})
                  </label>
                  <input
                    id="social-keyword"
                    type="text"
                    value={socialKeyword}
                    onChange={(e) => setSocialKeyword(e.target.value)}
                    placeholder="Contoh: aplikasi kasir ribet, susah catat stok, butuh aplikasi..."
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3.5 py-2.5 text-sm text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#F4D35E]"
                  />
                </div>

                {/* Platform-specific Sort & Time Filter */}
                {source === 'threads' ? (
                  <div>
                    <label
                      htmlFor="threads-sort"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Sort
                    </label>
                    <select
                      id="threads-sort"
                      value={threadsSort}
                      onChange={(e) => setThreadsSort(e.target.value as ThreadsSort)}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                    >
                      <option value="recent">Terbaru (Recent)</option>
                      <option value="top">Populer / Relevan (Top)</option>
                    </select>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label
                          htmlFor="x-sort"
                          className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                        >
                          Sort
                        </label>
                        <select
                          id="x-sort"
                          value={xSort}
                          onChange={(e) => setXSort(e.target.value as XSort)}
                          className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                        >
                          <option value="latest">Terbaru (Latest)</option>
                          <option value="top">Populer / Relevan (Top)</option>
                        </select>
                      </div>
                      <div>
                        <label
                          htmlFor="x-time-filter"
                          className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                        >
                          Rentang Waktu
                        </label>
                        <select
                          id="x-time-filter"
                          value={xTimeFilter}
                          onChange={(e) => setXTimeFilter(e.target.value as XTimeFilter)}
                          aria-describedby="x-time-filter-help"
                          className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
                        >
                          <option value="all">Semua</option>
                          <option value="day">24 Jam Terakhir</option>
                          <option value="week">7 Hari Terakhir</option>
                          <option value="month">30 Hari Terakhir</option>
                          <option value="year">1 Tahun Terakhir</option>
                        </select>
                      </div>
                    </div>
                    <p id="x-time-filter-help" className="text-[11px] text-[#A6A4B0]">
                      Rentang waktu menggunakan operator{' '}
                      <code className="font-mono text-[#F4D35E]">since:YYYY-MM-DD</code> otomatis
                      pada pencarian X.
                    </p>
                  </div>
                )}

                {/* Headless Toggle */}
                <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5">
                  <NeoToggle
                    checked={socialHeadless}
                    onChange={setSocialHeadless}
                    label="Headless Playwright"
                    description={socialHeadless ? 'Background' : 'Tampilkan browser'}
                    accent={source === 'threads' ? 'lavender' : 'mint'}
                  />
                </div>

                {/* Safety Cap Warning (Max 50 items) */}
                <div
                  data-testid="social-safety-warning"
                  className="flex items-start gap-2.5 rounded-xl border-2 border-[#F4D35E] bg-[#15151A] p-3 text-xs"
                >
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0 text-[#F4D35E]"
                    aria-hidden="true"
                  />
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-[#F4D35E]">
                        Peringatan Batas Aman Anti-Ban
                      </span>
                      <NeoBadge variant="yellow" size="xs" elevated={false}>
                        Maks {socialCap} item/run
                      </NeoBadge>
                    </div>
                    <p className="leading-relaxed text-[#A6A4B0]">
                      Scraper {source === 'threads' ? 'Threads' : 'X'} dibatasi keras maksimal{' '}
                      <span className="font-mono font-bold text-[#F2EFE9]">{socialCap} item</span>{' '}
                      per eksekusi dengan scroll perlahan (jeda acak 2–5 detik). Gunakan akun
                      cadangan saat login dan hindari menjalankan terlalu sering.
                    </p>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Smart Deduplication Toggles */}
            <div className="space-y-2.5 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5">
              <NeoToggle
                id="scrape-skip-existing"
                checked={skipExisting}
                onChange={setSkipExisting}
                label="Lewati Postingan Lama"
                description="Skip data yang sudah ada di DB dan lanjut cari postingan berikutnya"
                accent="mint"
              />
              <div className="border-t border-[#262630] pt-2.5">
                <NeoToggle
                  id="scrape-early-stop-duplicates"
                  checked={skipExisting && isChronologicalSort ? earlyStopOnDuplicates : false}
                  onChange={setEarlyStopOnDuplicates}
                  disabled={!skipExisting || !isChronologicalSort}
                  label="Berhenti Cepat Saat Duplikat"
                  description={
                    isChronologicalSort
                      ? 'Hentikan scroll jika ketemu 12 data lama berturut-turut'
                      : `Otomatis nonaktif pada sort "${activeSortValue}" — early stop hanya berlaku pada urutan terbaru`
                  }
                  accent="yellow"
                />
              </div>
            </div>

            {/* Shared Max Items + Submit */}
            <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:items-end">
              <div className="w-full sm:w-36">
                <label
                  htmlFor="scrape-max-items"
                  className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                >
                  {isSocialSource ? `Max Items (≤ ${socialCap})` : 'Max Items'}
                </label>
                <input
                  id="scrape-max-items"
                  type="number"
                  min={1}
                  max={isSocialSource ? socialCap : 500}
                  value={maxItems}
                  onChange={(e) => {
                    const upper = isSocialSource ? socialCap : 500;
                    setMaxItems(Math.max(1, Math.min(upper, Number(e.target.value) || (isSocialSource ? 30 : 50))));
                  }}
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5 font-mono text-sm font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                />
              </div>

              <div className="flex-1">
                <NeoButton
                  type="submit"
                  variant="coral"
                  fullWidth
                  loading={scraping}
                  leftIcon={<Play className="h-4 w-4" strokeWidth={2.5} />}
                >
                  Jalankan Scraper
                </NeoButton>
              </div>
            </div>

            {scrapeFeedback ? (
              <div
                role={scrapeFeedback.type === 'error' ? 'alert' : 'status'}
                className={`rounded-xl border-2 p-3 text-xs font-semibold ${
                  scrapeFeedback.type === 'error'
                    ? 'border-[#F07178] bg-[#15151A] text-[#F07178]'
                    : 'border-[#5ED3C6] bg-[#15151A] text-[#5ED3C6]'
                }`}
              >
                {scrapeFeedback.message}
              </div>
            ) : null}
          </form>
        </NeoCard>

        {/* Bottom Left: AI Analyzer (Gemini Web) Panel */}
        <NeoCard padding="md" accentTop="lavender" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#B49BF7] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]">
                <Bot className="h-5 w-5" strokeWidth={2.5} aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-bold text-[#F2EFE9]">AI Analyzer (Gemini Web)</h2>
                <p className="text-xs text-[#A6A4B0]">Playwright persistent profile · 0 API key</p>
              </div>
            </div>

            <NeoBadge variant="lavender" size="xs" elevated={false}>
              Playwright
            </NeoBadge>
          </div>

          {/* Pending Posts + Profile Session Status */}
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-[#A6A4B0]">
                Post Pending
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span
                  data-testid="gemini-pending-count"
                  className="font-mono text-2xl font-bold text-[#F4D35E]"
                >
                  {pendingPosts}
                </span>
                <span className="text-[11px] text-[#A6A4B0]">belum dianalisis</span>
              </div>
            </div>

            <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-[#A6A4B0]">
                Sesi Gemini Web
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {profileReady ? (
                  <NeoBadge
                    variant="mint"
                    size="xs"
                    elevated={false}
                    icon={<CheckCircle2 className="h-3 w-3" strokeWidth={2.5} />}
                  >
                    Profil Siap
                  </NeoBadge>
                ) : (
                  <NeoBadge
                    variant="yellow"
                    size="xs"
                    elevated={false}
                    icon={<ShieldAlert className="h-3 w-3" strokeWidth={2.5} />}
                  >
                    {profileExists ? 'Profil Kosong' : 'Belum Login'}
                  </NeoBadge>
                )}
              </div>
              <p className="mt-1 truncate font-mono text-[10px] text-[#A6A4B0]">
                {analyzeStatus?.geminiProfile.path ?? 'browser-profile/gemini'}
              </p>
            </div>
          </div>

          {!profileReady ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2.5 text-xs">
              <span className="text-[#A6A4B0]">
                Login sekali via CLI:{' '}
                <code className="font-mono font-bold text-[#F4D35E]">npm run login:gemini</code>
              </span>
              <button
                type="button"
                onClick={() => void handleCopyLoginCommand()}
                className="inline-flex items-center gap-1 rounded-lg border border-[#0B0B0F] bg-[#262630] px-2 py-1 text-[11px] font-bold text-[#F2EFE9] hover:text-[#F4D35E]"
              >
                {copiedLoginCmd ? (
                  <>
                    <Check className="h-3 w-3 text-[#5ED3C6]" aria-hidden="true" />
                    <span>Disalin</span>
                  </>
                ) : (
                  <>
                    <ClipboardCopy className="h-3 w-3" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          ) : null}

          {browserLocked ? (
            <div className="flex items-center gap-2 rounded-xl border-2 border-[#B49BF7] bg-[#15151A] px-3 py-2 text-xs font-semibold text-[#B49BF7]">
              <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Browser Playwright sedang dipakai ({analyzeStatus?.browserLock.activeHolder ?? 'active'}).
              </span>
            </div>
          ) : null}

          {/* Batch Size + Headless Toggle + Run Gemini Web */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="w-48 sm:w-52">
                <label
                  htmlFor="gemini-batch-size"
                  className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                >
                  Batch Gemini (10–60 post)
                </label>
                <input
                  id="gemini-batch-size"
                  type="number"
                  min={GEMINI_MIN_BATCH}
                  max={GEMINI_MAX_BATCH}
                  aria-describedby="gemini-batch-size-help"
                  value={batchSize}
                  onChange={(e) => setBatchSize(Number(e.target.value) || GEMINI_DEFAULT_BATCH)}
                  onBlur={() =>
                    setBatchSize((prev) =>
                      Math.max(
                        GEMINI_MIN_BATCH,
                        Math.min(GEMINI_MAX_BATCH, Math.trunc(prev) || GEMINI_DEFAULT_BATCH)
                      )
                    )
                  }
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2 font-mono text-sm font-bold text-[#F2EFE9] outline-none focus:border-[#B49BF7]"
                />
              </div>

              <div className="pb-1">
                <NeoToggle
                  checked={headless}
                  onChange={setHeadless}
                  label="Headless"
                  description={headless ? 'Background' : 'Tampilkan browser'}
                  accent="lavender"
                />
              </div>
            </div>
            <p
              id="gemini-batch-size-help"
              className="text-[11px] leading-relaxed text-[#A6A4B0]"
            >
              Otomatis menyesuaikan anggaran karakter (
              <span className="font-mono text-[#F2EFE9]">&lt;= 28rb kar</span>) untuk post panjang
              seperti Reddit.
            </p>
          </div>

          <NeoButton
            variant="lavender"
            fullWidth
            loading={runningGemini}
            disabled={pendingPosts === 0}
            onClick={() => void handleRunGemini()}
            leftIcon={<Sparkles className="h-4 w-4" strokeWidth={2.5} />}
          >
            Jalankan Gemini Web
          </NeoButton>

          {geminiFeedback ? (
            <div
              role={geminiFeedback.type === 'error' ? 'alert' : 'status'}
              className={`rounded-xl border-2 p-3 text-xs font-semibold ${
                geminiFeedback.type === 'error'
                  ? 'border-[#F07178] bg-[#15151A] text-[#F07178]'
                  : 'border-[#B49BF7] bg-[#15151A] text-[#B49BF7]'
              }`}
            >
              {geminiFeedback.message}
            </div>
          ) : null}

          {/* Collapsible Manual Fallback Section */}
          <details
            open={manualOpen}
            onToggle={(e) => setManualOpen((e.currentTarget as HTMLDetailsElement).open)}
            className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A]"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2 px-4 py-3 text-xs font-bold text-[#F2EFE9] select-none hover:text-[#F4D35E] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E]">
              <span className="inline-flex items-center gap-2">
                <FileJson className="h-4 w-4 text-[#F4D35E]" aria-hidden="true" />
                <span>Mode Fallback Manual (Copy Prompt &amp; Import JSON)</span>
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-[#A6A4B0] transition-transform ${
                  manualOpen ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              />
            </summary>

            <div className="space-y-3.5 border-t-2 border-[#0B0B0F] p-4">
              <p className="text-xs leading-relaxed text-[#A6A4B0]">
                Cadangan jika selector DOM Gemini Web berubah: salin prompt terstruktur lalu tempelkan
                hasil JSON dari <span className="font-mono text-[#F2EFE9]">gemini.google.com</span> di
                bawah ini.
              </p>

              <div className="space-y-2">
                <NeoButton
                  variant="yellow"
                  size="sm"
                  fullWidth
                  loading={copyingPrompt}
                  disabled={pendingPosts === 0}
                  onClick={() => void handleCopyPrompt()}
                  leftIcon={
                    promptFeedback?.type === 'success' ? (
                      <ClipboardCheck className="h-4 w-4" strokeWidth={2.5} />
                    ) : (
                      <ClipboardCopy className="h-4 w-4" strokeWidth={2.5} />
                    )
                  }
                >
                  Copy Prompt ke Clipboard
                </NeoButton>

                {promptFeedback ? (
                  <p
                    role="status"
                    className={`text-xs font-semibold ${
                      promptFeedback.type === 'error' ? 'text-[#F07178]' : 'text-[#5ED3C6]'
                    }`}
                  >
                    {promptFeedback.message}
                  </p>
                ) : null}

                {lastGeneratedPrompt ? (
                  <div className="text-[11px] font-mono text-[#A6A4B0]">
                    Prompt terakhir siap ({lastGeneratedPrompt.length.toLocaleString()} karakter).
                  </div>
                ) : null}
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="manual-json-textarea"
                  className="block text-xs font-bold text-[#F2EFE9]"
                >
                  Tempel Respons JSON Gemini
                </label>
                <textarea
                  id="manual-json-textarea"
                  rows={6}
                  value={manualJson}
                  onChange={(e) => setManualJson(e.target.value)}
                  placeholder='{"processed_post_ids": [1, 2], "pain_points": [...], "app_ideas": [...]}'
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3 font-mono text-xs leading-relaxed text-[#F2EFE9] placeholder-[#A6A4B0] outline-none ring-1 ring-inset ring-white/10 focus:border-[#5ED3C6]"
                />
                <NeoButton
                  variant="mint"
                  size="sm"
                  fullWidth
                  loading={importingJson}
                  onClick={() => void handleImportJson()}
                  leftIcon={<Upload className="h-4 w-4" strokeWidth={2.5} />}
                >
                  Import JSON
                </NeoButton>
              </div>

              {importSuccess ? (
                <div
                  role="status"
                  className="space-y-1 rounded-xl border-2 border-[#5ED3C6] bg-[#262630] p-3 text-xs text-[#5ED3C6]"
                >
                  <div className="flex items-center gap-1.5 font-bold">
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Import JSON Berhasil!</span>
                  </div>
                  <p className="font-mono text-[11px] text-[#F2EFE9]">
                    {importSuccess.postsMarkedAnalyzed} post analyzed ·{' '}
                    {importSuccess.painPointsInserted} pain points · {importSuccess.appIdeasCreated}{' '}
                    ide baru · {importSuccess.appIdeasUpdated} ide diperbarui
                  </p>
                </div>
              ) : null}

              {importError ? (
                <div
                  role="alert"
                  data-testid="zod-import-error"
                  className="space-y-2 rounded-xl border-2 border-[#F07178] bg-[#262630] p-3 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-bold text-[#F07178]">
                    <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>
                      Validasi Gagal{importError.code ? ` (${importError.code})` : ''}
                    </span>
                  </div>
                  <p className="text-[#F2EFE9]">{importError.message}</p>
                  {importError.issues && importError.issues.length > 0 ? (
                    <ul className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-[#0B0B0F] bg-[#15151A] p-2.5 font-mono text-[11px] text-[#F07178]">
                      {importError.issues.map((issue, idx) => (
                        <li key={`${issue.path}-${idx}`}>
                          <span className="font-bold text-[#F4D35E]">{issue.path}:</span>{' '}
                          {issue.message}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          </details>
        </NeoCard>
      </div>

      {/* Right Column: Live Logs SSE Panel */}
      <div className="lg:col-span-7 lg:self-start lg:sticky lg:top-6">
        <LiveLogsPanel logs={logs} connectionState={sseState} onClear={onClearLogs} />
      </div>
      </div>

      {/* Full-Width Auto Scheduler Panel */}
      <SchedulerPanel
        schedulerState={schedulerState}
        onSchedulerUpdated={onSchedulerUpdated}
      />
    </div>
  );
}
