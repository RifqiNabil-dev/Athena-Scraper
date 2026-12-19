import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  ExternalLink,
  Lightbulb,
  Loader2,
  MessageSquareQuote,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  fetchIdeaDetail,
  formatIdeaStatusLabel,
  formatShortDate,
  formatSourceLabel,
  getSafeExternalUrl,
  getSourceBadgeVariant,
  updateIdeaStatus,
  type AppIdeaDetail,
  type AppIdeaItem,
} from '../lib/api';
import { downloadIdeaMarkdown } from '../lib/markdown';
import { NeoBadge, NeoButton, NeoProgress, type NeoBadgeVariant } from './ui';

export interface IdeaDetailModalProps {
  idea: AppIdeaItem | null;
  onClose: () => void;
  onIdeaUpdated: (updated: AppIdeaItem) => void;
}

const STATUS_OPTIONS = [
  { value: 'new', label: 'New', activeVariant: 'yellow' as const },
  { value: 'validated', label: 'Validated', activeVariant: 'mint' as const },
  { value: 'archived', label: 'Archived', activeVariant: 'slate' as const },
] as const;

function getStatusBadgeVariant(status: string): NeoBadgeVariant {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'validated' || normalized === 'saved') return 'mint';
  if (normalized === 'archived') return 'muted';
  return 'yellow';
}

function getWtpBadgeVariant(signal: string): NeoBadgeVariant {
  const normalized = signal.trim().toLowerCase();
  if (normalized === 'high') return 'coral';
  if (normalized === 'medium') return 'yellow';
  if (normalized === 'low') return 'mint';
  return 'muted';
}

export function IdeaDetailModal({
  idea,
  onClose,
  onIdeaUpdated,
}: IdeaDetailModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const titleId = useId();

  const [detail, setDetail] = useState<AppIdeaDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [updatingStatus, setUpdatingStatus] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [exportedFilename, setExportedFilename] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (idea) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [idea]);

  useEffect(() => {
    if (!idea) {
      setDetail(null);
      setDetailError(null);
      setStatusError(null);
      setExportedFilename(null);
      return;
    }

    let cancelled = false;
    setLoadingDetail(true);
    setDetailError(null);
    setStatusError(null);
    setExportedFilename(null);

    fetchIdeaDetail(idea.id)
      .then((res) => {
        if (!cancelled) {
          setDetail(res.data);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(err instanceof Error ? err.message : 'Gagal memuat detail ide');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingDetail(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [idea]);

  const isPointerOutside = (event: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const handleStatusChange = async (nextStatus: string) => {
    if (!idea || updatingStatus) return;
    setUpdatingStatus(nextStatus);
    setStatusError(null);

    try {
      const res = await updateIdeaStatus(idea.id, nextStatus);
      onIdeaUpdated(res.data);
      setDetail((prev) => (prev ? { ...prev, status: res.data.status } : prev));
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Gagal mengubah status ide');
    } finally {
      setUpdatingStatus(null);
    }
  };

  const handleExportMarkdown = () => {
    const target = detail ?? idea;
    if (!target) return;
    const filename = downloadIdeaMarkdown(target);
    setExportedFilename(filename);
    setTimeout(() => {
      setExportedFilename((current) => (current === filename ? null : current));
    }, 3000);
  };

  const activeIdea = detail ?? idea;
  const normalizedStatus = (activeIdea?.status ?? 'new').trim().toLowerCase();

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = isPointerOutside(event);
      }}
      onPointerUp={(event) => {
        if (pressedOutsideRef.current && isPointerOutside(event)) {
          dialogRef.current?.close();
        }
        pressedOutsideRef.current = false;
      }}
      className="m-auto max-h-[90vh] w-[calc(100%-1.5rem)] max-w-3xl overflow-hidden rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-0 text-[#F2EFE9] shadow-[6px_6px_0px_0px_#0B0B0F] ring-1 ring-inset ring-white/10"
    >
      {activeIdea ? (
        <div className="flex max-h-[90vh] flex-col">
          {/* Top solid accent bar */}
          <div
            aria-hidden="true"
            className="h-2 w-full shrink-0 border-b-2 border-[#0B0B0F] bg-[#B49BF7]"
          />

          {/* Modal Header */}
          <div className="flex items-start justify-between gap-4 border-b-2 border-[#0B0B0F] bg-[#262630] px-5 py-4 sm:px-6">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <NeoBadge variant={getStatusBadgeVariant(activeIdea.status)} size="xs" elevated={false}>
                  {formatIdeaStatusLabel(activeIdea.status)}
                </NeoBadge>
                {activeIdea.categories.map((cat) => (
                  <NeoBadge key={cat} variant="pink" size="xs" elevated={false}>
                    #{cat}
                  </NeoBadge>
                ))}
              </div>
              <h1
                id={titleId}
                className="text-xl font-bold leading-snug text-[#F2EFE9] sm:text-2xl"
              >
                {activeIdea.title}
              </h1>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#A6A4B0]">
                <span className="inline-flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5 text-[#5ED3C6]" aria-hidden="true" />
                  <span>{activeIdea.target_user}</span>
                </span>
                <span className="font-mono text-[#F2EFE9]">
                  {activeIdea.evidence_count} bukti kutipan
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => dialogRef.current?.close()}
              aria-label="Tutup modal detail ide"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] text-[#F2EFE9] shadow-[3px_3px_0px_0px_#0B0B0F] transition-all hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E]"
            >
              <X className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
            </button>
          </div>

          {/* Scrollable Modal Body */}
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6">
            {/* Urgency & Action Controls */}
            <div className="grid gap-4 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 sm:grid-cols-12 sm:items-center">
              <div className="sm:col-span-5">
                <NeoProgress value={activeIdea.avg_urgency} max={5} label="Rata-rata Urgensi" />
              </div>

              <div className="flex flex-col gap-2 sm:col-span-7 sm:items-end">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-[#A6A4B0]">Ubah Status:</span>
                  {STATUS_OPTIONS.map((opt) => {
                    const isCurrent =
                      normalizedStatus === opt.value ||
                      (opt.value === 'validated' && normalizedStatus === 'saved');
                    return (
                      <NeoButton
                        key={opt.value}
                        size="sm"
                        variant={isCurrent ? opt.activeVariant : 'surface'}
                        loading={updatingStatus === opt.value}
                        disabled={Boolean(updatingStatus)}
                        onClick={() => void handleStatusChange(opt.value)}
                      >
                        {opt.label}
                      </NeoButton>
                    );
                  })}
                </div>
                {statusError ? (
                  <p className="text-xs font-semibold text-[#F07178]" role="alert">
                    {statusError}
                  </p>
                ) : null}
              </div>
            </div>

            {/* Problem & Solution */}
            <div className="grid gap-4 sm:grid-cols-2">
              <section className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4">
                <div className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#F07178]">
                  <AlertCircle className="h-4 w-4" aria-hidden="true" />
                  <span>Problem Statement</span>
                </div>
                <p className="text-sm leading-relaxed text-[#F2EFE9]">
                  {activeIdea.problem_statement}
                </p>
              </section>

              <section className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4">
                <div className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#5ED3C6]">
                  <Lightbulb className="h-4 w-4" aria-hidden="true" />
                  <span>Proposed Solution</span>
                </div>
                <p className="text-sm leading-relaxed text-[#F2EFE9]">
                  {activeIdea.proposed_solution}
                </p>
              </section>
            </div>

            {/* Evidence Quotes from raw_posts */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-sm font-bold text-[#F2EFE9]">
                  <MessageSquareQuote className="h-4 w-4 text-[#F4D35E]" aria-hidden="true" />
                  <span>Kutipan Komentar Asli (raw_posts)</span>
                </h2>
                <span className="font-mono text-xs text-[#A6A4B0]">
                  {detail ? `${detail.source_posts.length} kutipan` : `${activeIdea.evidence_count} bukti`}
                </span>
              </div>

              {loadingDetail ? (
                <div className="flex items-center gap-2.5 rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 text-sm text-[#A6A4B0]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#B49BF7]" aria-hidden="true" />
                  <span>Memuat kutipan komentar asli dari SQLite...</span>
                </div>
              ) : detailError ? (
                <div
                  role="alert"
                  className="rounded-xl border-2 border-[#F07178] bg-[#15151A] p-4 text-sm text-[#F07178]"
                >
                  {detailError}
                </div>
              ) : detail && detail.source_posts.length > 0 ? (
                <div className="space-y-3">
                  {detail.source_posts.map((post) => {
                    const safeUrl = getSafeExternalUrl(post.url);
                    const isPlayStore = post.source === 'playstore';
                    return (
                      <article
                        key={post.id}
                        className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <NeoBadge
                              variant={getSourceBadgeVariant(post.source)}
                              size="xs"
                              elevated={false}
                            >
                              {formatSourceLabel(post.source)}
                            </NeoBadge>
                            <span className="font-mono text-xs text-[#A6A4B0]">#{post.id}</span>
                            {post.rating_or_score !== null ? (
                              <span className="rounded-full border border-[#0B0B0F] bg-[#262630] px-2 py-0.5 font-mono text-[11px] font-bold text-[#F4D35E]">
                                {isPlayStore
                                  ? `★ ${post.rating_or_score}`
                                  : `▲ ${post.rating_or_score}`}
                              </span>
                            ) : null}
                            <span className="text-xs text-[#A6A4B0]">
                              {formatShortDate(post.posted_at)}
                            </span>
                          </div>

                          {safeUrl ? (
                            <a
                              href={safeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#5ED3C6] underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E]"
                            >
                              <span>Sumber Asli</span>
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                          ) : null}
                        </div>

                        <blockquote className="border-l-4 border-[#F4D35E] pl-3 text-sm leading-relaxed text-[#F2EFE9]">
                          {post.content}
                        </blockquote>

                        {post.pain_points.length > 0 ? (
                          <div className="space-y-1.5 pt-1">
                            {post.pain_points.map((pp) => (
                              <div
                                key={pp.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#0B0B0F] bg-[#262630] px-3 py-2 text-xs"
                              >
                                <div className="flex items-start gap-2 text-[#F2EFE9]">
                                  <Sparkles
                                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#B49BF7]"
                                    aria-hidden="true"
                                  />
                                  <span>{pp.problem_summary}</span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <NeoBadge variant="pink" size="xs" elevated={false}>
                                    {pp.category}
                                  </NeoBadge>
                                  <NeoBadge variant="yellow" size="xs" elevated={false}>
                                    U:{pp.urgency_score}/5
                                  </NeoBadge>
                                  <NeoBadge
                                    variant={getWtpBadgeVariant(pp.willingness_to_pay_signal)}
                                    size="xs"
                                    elevated={false}
                                  >
                                    WTP: {pp.willingness_to_pay_signal}
                                  </NeoBadge>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 text-sm text-[#A6A4B0]">
                  Tidak ada kutipan raw_posts yang terhubung untuk ide ini.
                </div>
              )}
            </section>
          </div>

          {/* Modal Footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-[#0B0B0F] bg-[#262630] px-5 py-3.5 sm:px-6">
            <div className="min-h-[1.25rem] text-xs font-semibold text-[#5ED3C6]" role="status">
              {exportedFilename ? `Berhasil mengunduh ${exportedFilename}` : ''}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <NeoButton
                variant="mint"
                size="sm"
                onClick={handleExportMarkdown}
                leftIcon={
                  exportedFilename ? (
                    <Check className="h-4 w-4" strokeWidth={2.5} />
                  ) : (
                    <Download className="h-4 w-4" strokeWidth={2.5} />
                  )
                }
              >
                Export to Markdown
              </NeoButton>
              <NeoButton
                variant="surface"
                size="sm"
                onClick={() => dialogRef.current?.close()}
              >
                Tutup
              </NeoButton>
            </div>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
