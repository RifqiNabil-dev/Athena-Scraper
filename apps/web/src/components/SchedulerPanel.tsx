import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Save,
  Sparkles,
} from 'lucide-react';
import {
  updateScheduler,
  type PlayStoreSort,
  type RedditSort,
  type RedditTimeFilter,
  type SchedulerConfig,
  type SchedulerSource,
  type SchedulerStatePayload,
  type ThreadsSort,
  type UpdateSchedulerInput,
  type XSort,
  type XTimeFilter,
} from '../lib/api';
import { NeoBadge, NeoButton, NeoCard, NeoToggle } from './ui';

export interface SchedulerPanelProps {
  schedulerState: SchedulerStatePayload | null;
  onSchedulerUpdated: (nextState: SchedulerStatePayload) => void;
}

const SOCIAL_MAX_ITEMS_CAP = 50;
const GEMINI_MIN_BATCH = 10;
const GEMINI_DEFAULT_BATCH = 35;
const GEMINI_MAX_BATCH = 60;

const CRON_PRESETS = [
  { label: 'Mingguan — Senin 09:00', value: '0 9 * * 1' },
  { label: 'Dua Kali Seminggu — Sen & Kam 09:00', value: '0 9 * * 1,4' },
  { label: 'Harian — Setiap 08:00', value: '0 8 * * *' },
] as const;

function formatDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(d);
  } catch {
    return d.toLocaleString('id-ID');
  }
}

interface SchedulerDraft {
  enabled: boolean;
  cronExpression: string;
  timezone: string;
  source: SchedulerSource;
  target: string;
  playstoreMode: 'auto' | 'appId' | 'search';
  playstoreSort: PlayStoreSort;
  minRating: number;
  maxRating: number;
  lang: string;
  country: string;
  redditSubreddits: string;
  redditSort: RedditSort;
  redditTimeFilter: RedditTimeFilter;
  threadsSort: ThreadsSort;
  xSort: XSort;
  xTimeFilter: XTimeFilter;
  maxItems: number;
  skipExisting: boolean;
  earlyStopOnDuplicates: boolean;
  autoAnalyze: boolean;
  analyzeLimit: number;
}

function configToDraft(cfg: SchedulerConfig): SchedulerDraft {
  return {
    enabled: cfg.enabled,
    cronExpression: cfg.cronExpression,
    timezone: cfg.timezone,
    source: cfg.source,
    target: cfg.target,
    playstoreMode: cfg.playstoreMode,
    playstoreSort: cfg.playstoreSort ?? 'newest',
    minRating: cfg.minRating,
    maxRating: cfg.maxRating,
    lang: cfg.lang,
    country: cfg.country,
    redditSubreddits: cfg.redditSubreddits,
    redditSort: cfg.redditSort,
    redditTimeFilter: cfg.redditTimeFilter,
    threadsSort: cfg.threadsSort ?? 'recent',
    xSort: cfg.xSort ?? 'latest',
    xTimeFilter: cfg.xTimeFilter ?? 'all',
    maxItems: cfg.maxItems,
    skipExisting: cfg.skipExisting ?? true,
    earlyStopOnDuplicates: cfg.earlyStopOnDuplicates ?? true,
    autoAnalyze: cfg.autoAnalyze,
    analyzeLimit: cfg.analyzeLimit,
  };
}

const INITIAL_DRAFT: SchedulerDraft = {
  enabled: false,
  cronExpression: '0 9 * * 1',
  timezone: 'Asia/Jakarta',
  source: 'playstore',
  target: 'aplikasi kasir umkm',
  playstoreMode: 'auto',
  playstoreSort: 'newest',
  minRating: 1,
  maxRating: 3,
  lang: 'id',
  country: 'id',
  redditSubreddits: 'indonesia,androidapps,apps,saas',
  redditSort: 'new',
  redditTimeFilter: 'week',
  threadsSort: 'recent',
  xSort: 'latest',
  xTimeFilter: 'all',
  maxItems: 50,
  skipExisting: true,
  earlyStopOnDuplicates: true,
  autoAnalyze: true,
  analyzeLimit: GEMINI_DEFAULT_BATCH,
};

export function SchedulerPanel({
  schedulerState,
  onSchedulerUpdated,
}: SchedulerPanelProps) {
  const [draft, setDraft] = useState<SchedulerDraft>(() =>
    schedulerState ? configToDraft(schedulerState.data) : INITIAL_DRAFT
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!schedulerState) return;
    setDraft(configToDraft(schedulerState.data));
  }, [schedulerState]);

  const isSocialSource = draft.source === 'threads' || draft.source === 'x';
  const isDraftChronologicalSort =
    (draft.source === 'playstore' && draft.playstoreSort === 'newest') ||
    (draft.source === 'reddit' && draft.redditSort === 'new') ||
    (draft.source === 'threads' && draft.threadsSort === 'recent') ||
    (draft.source === 'x' && draft.xSort === 'latest');
  const presetValue =
    CRON_PRESETS.find((p) => p.value === draft.cronExpression.trim())?.value ?? 'custom';

  const runtime = schedulerState?.runtime;
  const persisted = schedulerState?.data;

  const persistUpdate = async (
    payload: UpdateSchedulerInput,
    successMessage: string
  ) => {
    setFeedback(null);
    setSaving(true);
    try {
      const nextState = await updateScheduler(payload);
      onSchedulerUpdated(nextState);
      setDraft(configToDraft(nextState.data));
      setFeedback({ type: 'success', message: successMessage });
    } catch (err) {
      setFeedback({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Gagal menyimpan konfigurasi scheduler.',
      });
    } finally {
      setSaving(false);
    }
  };

  const buildPayload = (overrides?: Partial<SchedulerDraft>): UpdateSchedulerInput => {
    const merged = { ...draft, ...overrides };
    const upperMax =
      merged.source === 'threads' || merged.source === 'x' ? SOCIAL_MAX_ITEMS_CAP : 500;
    return {
      enabled: merged.enabled,
      cronExpression: merged.cronExpression.trim(),
      timezone: merged.timezone.trim() || 'Asia/Jakarta',
      source: merged.source,
      target: merged.target.trim(),
      playstoreMode: merged.playstoreMode,
      playstoreSort: merged.playstoreSort,
      minRating: merged.minRating,
      maxRating: merged.maxRating,
      lang: merged.lang,
      country: merged.country,
      redditSubreddits: merged.redditSubreddits.trim(),
      redditSort: merged.redditSort,
      redditTimeFilter: merged.redditTimeFilter,
      threadsSort: merged.threadsSort,
      xSort: merged.xSort,
      xTimeFilter: merged.xTimeFilter,
      maxItems: Math.max(1, Math.min(upperMax, Math.trunc(merged.maxItems) || 50)),
      skipExisting: merged.skipExisting,
      earlyStopOnDuplicates: merged.earlyStopOnDuplicates,
      autoAnalyze: merged.autoAnalyze,
      analyzeLimit: Math.max(
        GEMINI_MIN_BATCH,
        Math.min(GEMINI_MAX_BATCH, Math.trunc(merged.analyzeLimit) || GEMINI_DEFAULT_BATCH)
      ),
    };
  };

  const handleToggleEnabled = (nextChecked: boolean) => {
    setDraft((prev) => ({ ...prev, enabled: nextChecked }));
    void persistUpdate(
      buildPayload({ enabled: nextChecked }),
      nextChecked
        ? 'Scheduler otomatis diaktifkan dan disimpan ke scheduler.json.'
        : 'Scheduler otomatis dinonaktifkan.'
    );
  };

  const handleSourceChange = (nextSource: SchedulerSource) => {
    setDraft((prev) => ({
      ...prev,
      source: nextSource,
      maxItems:
        nextSource === 'threads' || nextSource === 'x'
          ? Math.max(1, Math.min(SOCIAL_MAX_ITEMS_CAP, prev.maxItems || 30))
          : prev.maxItems,
    }));
    setFeedback(null);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void persistUpdate(
      buildPayload(),
      'Konfigurasi jadwal & preset pencarian berhasil disimpan.'
    );
  };

  const lastRunStatusBadge = (() => {
    const status = persisted?.lastRunStatus ?? 'idle';
    if (status === 'completed') return { variant: 'mint' as const, label: 'Completed' };
    if (status === 'failed') return { variant: 'coral' as const, label: 'Failed' };
    if (status === 'running') return { variant: 'yellow' as const, label: 'Running' };
    return { variant: 'muted' as const, label: 'Idle' };
  })();

  return (
    <NeoCard padding="md" accentTop="yellow" data-testid="scheduler-panel">
      <form
        aria-labelledby="scheduler-heading"
        onSubmit={handleSubmit}
        className="space-y-5"
      >
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 border-[#0B0B0F] pb-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#F4D35E] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]">
              <CalendarClock className="h-5 w-5" strokeWidth={2.5} aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="scheduler-heading" className="text-base font-bold text-[#F2EFE9]">
                  Auto Scheduler (node-cron)
                </h2>
                <NeoBadge
                  variant={persisted?.enabled ? 'mint' : 'muted'}
                  size="xs"
                  elevated={false}
                >
                  {persisted?.enabled ? 'Aktif' : 'Nonaktif'}
                </NeoBadge>
                {runtime?.nextRunAt ? (
                  <NeoBadge
                    variant="slate"
                    size="xs"
                    elevated={false}
                    icon={<Clock className="h-3 w-3 text-[#F4D35E]" strokeWidth={2.5} />}
                  >
                    Next: {formatDateTime(runtime.nextRunAt, persisted?.timezone)}
                  </NeoBadge>
                ) : null}
              </div>
              <p className="text-xs text-[#A6A4B0]">
                Jadwal otomatis tersimpan di{' '}
                <code className="font-mono text-[#F2EFE9]">
                  DATA_DIR/{runtime?.configPath ?? 'scheduler.json'}
                </code>{' '}
                · menghormati <code className="font-mono text-[#F2EFE9]">browserLock</code>
              </p>
            </div>
          </div>

          <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3.5 py-2">
            <NeoToggle
              id="scheduler-enabled-toggle"
              checked={draft.enabled}
              onChange={handleToggleEnabled}
              disabled={saving}
              label="Jadwal Aktif"
              description={draft.enabled ? 'Jalan otomatis' : 'Dijeda'}
              accent="yellow"
            />
          </div>
        </div>

        {/* 3-Column Form Grid */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Column 1: Cron Schedule */}
          <section
            aria-labelledby="scheduler-col-cron"
            className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4"
          >
            <h3
              id="scheduler-col-cron"
              className="border-b-2 border-[#0B0B0F] pb-2 mb-3 text-xs font-bold uppercase tracking-wider text-[#F4D35E]"
            >
              1. Jadwal Cron
            </h3>

            <div className="space-y-3">

            <div>
              <label
                htmlFor="scheduler-cron-preset"
                className="mb-1 block text-xs font-bold text-[#F2EFE9]"
              >
                Preset Frekuensi
              </label>
              <select
                id="scheduler-cron-preset"
                name="cronPreset"
                value={presetValue}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val !== 'custom') {
                    setDraft((prev) => ({ ...prev, cronExpression: val }));
                    setFeedback(null);
                  }
                }}
                className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
              >
                {CRON_PRESETS.map((preset) => (
                  <option key={preset.value} value={preset.value}>
                    {preset.label}
                  </option>
                ))}
                <option value="custom">Custom Cron</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="scheduler-cron"
                className="mb-1 block text-xs font-bold text-[#F2EFE9]"
              >
                Jadwal Cron (node-cron)
              </label>
              <input
                id="scheduler-cron"
                name="cronExpression"
                type="text"
                value={draft.cronExpression}
                onChange={(e) => {
                  setDraft((prev) => ({ ...prev, cronExpression: e.target.value }));
                  setFeedback(null);
                }}
                aria-describedby="scheduler-cron-help"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="0 9 * * 1"
                className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 font-mono text-xs font-bold text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#F4D35E]"
              />
              <p id="scheduler-cron-help" className="mt-1 text-[11px] text-[#A6A4B0]">
                Format 5 kolom: menit jam tanggal bulan hari. Default mingguan:{' '}
                <code className="font-mono text-[#F4D35E]">0 9 * * 1</code> (Senin 09:00).
              </p>
            </div>

            <div>
              <label
                htmlFor="scheduler-timezone"
                className="mb-1 block text-xs font-bold text-[#A6A4B0]"
              >
                Zona Waktu (TZ)
              </label>
              <input
                id="scheduler-timezone"
                name="timezone"
                type="text"
                value={draft.timezone}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, timezone: e.target.value }))
                }
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 font-mono text-xs text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
              />
            </div>
            </div>
          </section>

          {/* Column 2: Search Preset */}
          <section
            aria-labelledby="scheduler-col-preset"
            className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4"
          >
            <h3
              id="scheduler-col-preset"
              className="border-b-2 border-[#0B0B0F] pb-2 mb-3 text-xs font-bold uppercase tracking-wider text-[#5ED3C6]"
            >
              2. Preset Pencarian
            </h3>

            <div className="space-y-3">

            <div>
              <label
                htmlFor="scheduler-source"
                className="mb-1 block text-xs font-bold text-[#F2EFE9]"
              >
                Sumber Preset
              </label>
              <select
                id="scheduler-source"
                name="source"
                value={draft.source}
                onChange={(e) => handleSourceChange(e.target.value as SchedulerSource)}
                className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
              >
                <option value="playstore">Google Play Store</option>
                <option value="reddit">Reddit (.json)</option>
                <option value="threads">Threads (Playwright)</option>
                <option value="x">X / Twitter (Playwright)</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="scheduler-target"
                className="mb-1 block text-xs font-bold text-[#F2EFE9]"
              >
                Target Pencarian Terjadwal
              </label>
              <input
                id="scheduler-target"
                name="target"
                type="text"
                value={draft.target}
                onChange={(e) => {
                  setDraft((prev) => ({ ...prev, target: e.target.value }));
                  setFeedback(null);
                }}
                placeholder={
                  draft.source === 'playstore'
                    ? 'App ID, URL, atau keyword Play Store'
                    : draft.source === 'reddit'
                      ? 'need an app, aplikasi ribet'
                      : 'Keyword keluhan media sosial'
                }
                className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 text-xs text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#5ED3C6]"
              />
            </div>

            {draft.source === 'reddit' ? (
              <div className="space-y-3">
                <div>
                  <label
                    htmlFor="scheduler-reddit-communities"
                    className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                  >
                    Komunitas Reddit (pisahkan koma)
                  </label>
                  <input
                    id="scheduler-reddit-communities"
                    name="redditSubreddits"
                    type="text"
                    value={draft.redditSubreddits}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, redditSubreddits: e.target.value }))
                    }
                    placeholder="indonesia,androidapps,apps,saas"
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 font-mono text-xs text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#5ED3C6]"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label
                      htmlFor="scheduler-reddit-sort"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Sort Reddit
                    </label>
                    <select
                      id="scheduler-reddit-sort"
                      name="redditSort"
                      value={draft.redditSort}
                      onChange={(e) => {
                        setDraft((prev) => ({
                          ...prev,
                          redditSort: e.target.value as RedditSort,
                        }));
                        setFeedback(null);
                      }}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                    >
                      <option value="new">New</option>
                      <option value="relevance">Relevance</option>
                      <option value="top">Top</option>
                      <option value="hot">Hot</option>
                      <option value="comments">Comments</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="scheduler-reddit-time"
                      className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                    >
                      Rentang Waktu
                    </label>
                    <select
                      id="scheduler-reddit-time"
                      name="redditTimeFilter"
                      value={draft.redditTimeFilter}
                      onChange={(e) => {
                        setDraft((prev) => ({
                          ...prev,
                          redditTimeFilter: e.target.value as RedditTimeFilter,
                        }));
                        setFeedback(null);
                      }}
                      className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                    >
                      <option value="hour">1 Jam</option>
                      <option value="day">24 Jam</option>
                      <option value="week">1 Minggu</option>
                      <option value="month">1 Bulan</option>
                      <option value="year">1 Tahun</option>
                      <option value="all">Semua</option>
                    </select>
                  </div>
                </div>
              </div>
            ) : null}

            {draft.source === 'playstore' ? (
              <div>
                <label
                  htmlFor="scheduler-ps-sort"
                  className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                >
                  Urutan Ulasan
                </label>
                <select
                  id="scheduler-ps-sort"
                  name="playstoreSort"
                  value={draft.playstoreSort}
                  onChange={(e) => {
                    setDraft((prev) => ({
                      ...prev,
                      playstoreSort: e.target.value as PlayStoreSort,
                    }));
                    setFeedback(null);
                  }}
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                >
                  <option value="newest">Terbaru</option>
                  <option value="helpfulness">Paling Membantu (Relevan)</option>
                  <option value="rating">Berdasarkan Rating</option>
                </select>
              </div>
            ) : draft.source === 'threads' ? (
              <div>
                <label
                  htmlFor="scheduler-threads-sort"
                  className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                >
                  Sort Threads
                </label>
                <select
                  id="scheduler-threads-sort"
                  name="threadsSort"
                  value={draft.threadsSort}
                  onChange={(e) => {
                    setDraft((prev) => ({
                      ...prev,
                      threadsSort: e.target.value as ThreadsSort,
                    }));
                    setFeedback(null);
                  }}
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                >
                  <option value="recent">Terbaru (Recent)</option>
                  <option value="top">Populer / Relevan (Top)</option>
                </select>
              </div>
            ) : draft.source === 'x' ? (
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="scheduler-x-sort"
                    className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                  >
                    Sort X
                  </label>
                  <select
                    id="scheduler-x-sort"
                    name="xSort"
                    value={draft.xSort}
                    onChange={(e) => {
                      setDraft((prev) => ({
                        ...prev,
                        xSort: e.target.value as XSort,
                      }));
                      setFeedback(null);
                    }}
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                  >
                    <option value="latest">Terbaru (Latest)</option>
                    <option value="top">Populer / Relevan (Top)</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="scheduler-x-time"
                    className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                  >
                    Rentang Waktu X
                  </label>
                  <select
                    id="scheduler-x-time"
                    name="xTimeFilter"
                    value={draft.xTimeFilter}
                    onChange={(e) => {
                      setDraft((prev) => ({
                        ...prev,
                        xTimeFilter: e.target.value as XTimeFilter,
                      }));
                      setFeedback(null);
                    }}
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                  >
                    <option value="all">Semua</option>
                    <option value="day">24 Jam Terakhir</option>
                    <option value="week">7 Hari Terakhir</option>
                    <option value="month">30 Hari Terakhir</option>
                    <option value="year">1 Tahun Terakhir</option>
                  </select>
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="scheduler-max-items"
                  className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                >
                  {isSocialSource
                    ? `Batas Item (≤ ${SOCIAL_MAX_ITEMS_CAP})`
                    : 'Batas Item / Run'}
                </label>
                <input
                  id="scheduler-max-items"
                  name="maxItems"
                  type="number"
                  min={1}
                  max={isSocialSource ? SOCIAL_MAX_ITEMS_CAP : 500}
                  value={draft.maxItems}
                  onChange={(e) => {
                    const upper = isSocialSource ? SOCIAL_MAX_ITEMS_CAP : 500;
                    const parsed = Number(e.target.value) || (isSocialSource ? 30 : 50);
                    setDraft((prev) => ({
                      ...prev,
                      maxItems: Math.max(1, Math.min(upper, parsed)),
                    }));
                  }}
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 font-mono text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                />
              </div>

              {draft.source === 'playstore' ? (
                <div>
                  <label
                    htmlFor="scheduler-ps-mode"
                    className="mb-1 block text-xs font-bold text-[#A6A4B0]"
                  >
                    Mode Play Store
                  </label>
                  <select
                    id="scheduler-ps-mode"
                    name="playstoreMode"
                    value={draft.playstoreMode}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        playstoreMode: e.target.value as 'auto' | 'appId' | 'search',
                      }))
                    }
                    className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-2.5 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
                  >
                    <option value="auto">Auto</option>
                    <option value="appId">App ID</option>
                    <option value="search">Search</option>
                  </select>
                </div>
              ) : isSocialSource ? (
                <div className="flex items-end pb-1">
                  <NeoBadge variant="yellow" size="xs" elevated={false}>
                    Anti-Ban ≤ 50
                  </NeoBadge>
                </div>
              ) : null}
            </div>

            <div className="space-y-2.5 rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2.5">
              <NeoToggle
                id="scheduler-skip-existing-toggle"
                checked={draft.skipExisting}
                onChange={(checked) => {
                  setDraft((prev) => ({ ...prev, skipExisting: checked }));
                  setFeedback(null);
                }}
                label="Lewati Postingan Lama"
                description="Hemat waktu & kuota jadwal rutin"
                accent="mint"
              />
              <div className="border-t border-[#15151A] pt-2">
                <NeoToggle
                  id="scheduler-early-stop-toggle"
                  checked={draft.skipExisting ? draft.earlyStopOnDuplicates : false}
                  disabled={!draft.skipExisting}
                  onChange={(checked) => {
                    setDraft((prev) => ({ ...prev, earlyStopOnDuplicates: checked }));
                    setFeedback(null);
                  }}
                  label="Berhenti Cepat Saat Duplikat"
                  description={
                    isDraftChronologicalSort
                      ? 'Hentikan scroll jika ketemu 12 data lama berturut-turut'
                      : 'Catatan: otomatis diabaikan saat sort non-kronologis aktif (hanya berlaku pada urutan terbaru)'
                  }
                  accent="yellow"
                />
              </div>
            </div>
            </div>
          </section>

          {/* Column 3: Auto-Analyze Gemini Web & Last Run Status */}
          <section
            aria-labelledby="scheduler-col-gemini"
            className="flex flex-col justify-between rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4"
          >
            <div>
              <h3
                id="scheduler-col-gemini"
                className="border-b-2 border-[#0B0B0F] pb-2 mb-3 text-xs font-bold uppercase tracking-wider text-[#B49BF7]"
              >
                3. Auto-Run Gemini Web
              </h3>

              <div className="space-y-3">
              <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2.5">
                <NeoToggle
                  id="scheduler-auto-analyze-toggle"
                  checked={draft.autoAnalyze}
                  onChange={(checked) =>
                    setDraft((prev) => ({ ...prev, autoAnalyze: checked }))
                  }
                  label="Auto-run Gemini Web"
                  description="Analisis otomatis setelah scrape selesai"
                  accent="lavender"
                />
              </div>

              <div className={draft.autoAnalyze ? '' : 'opacity-60'}>
                <label
                  htmlFor="scheduler-analyze-limit"
                  className="mb-1 flex items-center gap-1.5 text-xs font-bold text-[#A6A4B0]"
                >
                  <Sparkles className="h-3.5 w-3.5 text-[#B49BF7]" aria-hidden="true" />
                  <span>Batch Gemini (10–60 post)</span>
                </label>
                <input
                  id="scheduler-analyze-limit"
                  name="analyzeLimit"
                  type="number"
                  min={GEMINI_MIN_BATCH}
                  max={GEMINI_MAX_BATCH}
                  aria-describedby="scheduler-analyze-limit-help"
                  disabled={!draft.autoAnalyze}
                  value={draft.analyzeLimit}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      analyzeLimit: Number(e.target.value) || GEMINI_DEFAULT_BATCH,
                    }))
                  }
                  onBlur={() =>
                    setDraft((prev) => ({
                      ...prev,
                      analyzeLimit: Math.max(
                        GEMINI_MIN_BATCH,
                        Math.min(
                          GEMINI_MAX_BATCH,
                          Math.trunc(prev.analyzeLimit) || GEMINI_DEFAULT_BATCH
                        )
                      ),
                    }))
                  }
                  className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#262630] px-3 py-2 font-mono text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#B49BF7] disabled:cursor-not-allowed"
                />
                <p
                  id="scheduler-analyze-limit-help"
                  className="mt-1 text-[11px] leading-relaxed text-[#A6A4B0]"
                >
                  Otomatis menyesuaikan anggaran karakter (
                  <span className="font-mono text-[#F2EFE9]">&lt;= 28rb kar</span>) untuk post
                  panjang seperti Reddit.
                </p>
              </div>

              {/* Last Run Summary */}
              <div className="space-y-1.5 rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-[#A6A4B0]">Eksekusi Terakhir</span>
                  <NeoBadge
                    variant={lastRunStatusBadge.variant}
                    size="xs"
                    elevated={false}
                  >
                    {lastRunStatusBadge.label}
                  </NeoBadge>
                </div>
                <p className="font-mono text-[11px] text-[#F2EFE9]">
                  {formatDateTime(persisted?.lastRunAt, persisted?.timezone)}
                </p>
                {persisted?.lastRunSummary ? (
                  <p className="leading-relaxed text-[11px] text-[#A6A4B0]">
                    {persisted.lastRunSummary}
                  </p>
                ) : (
                  <p className="text-[11px] text-[#A6A4B0]">
                    Belum ada eksekusi terjadwal.
                  </p>
                )}
              </div>
              </div>
            </div>

            <div className="pt-3">
              <NeoButton
                type="submit"
                variant="yellow"
                fullWidth
                loading={saving}
                leftIcon={<Save className="h-4 w-4" strokeWidth={2.5} />}
              >
                Simpan Konfigurasi Jadwal
              </NeoButton>
            </div>
          </section>
        </div>

        {feedback ? (
          <div
            role={feedback.type === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            data-testid="scheduler-feedback"
            className={`flex items-center gap-2 rounded-xl border-2 p-3 text-xs font-semibold ${
              feedback.type === 'error'
                ? 'border-[#F07178] bg-[#15151A] text-[#F07178]'
                : 'border-[#5ED3C6] bg-[#15151A] text-[#5ED3C6]'
            }`}
          >
            {feedback.type === 'error' ? (
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{feedback.message}</span>
          </div>
        ) : null}
      </form>
    </NeoCard>
  );
}
