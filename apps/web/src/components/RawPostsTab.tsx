import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Search,
  SkipForward,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteRawPost,
  fetchPosts,
  formatShortDate,
  formatSourceLabel,
  getSafeExternalUrl,
  getSourceBadgeVariant,
  updateRawPostAnalyzed,
  type RawPostItem,
} from '../lib/api';
import { NeoBadge, NeoButton, NeoCard } from './ui';

export interface RawPostsTabProps {
  refreshSignal: number;
  onPostsMutated?: () => void;
}

const PAGE_SIZE = 50;

export function RawPostsTab({ refreshSignal, onPostsMutated }: RawPostsTabProps) {
  const [posts, setPosts] = useState<RawPostItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'analyzed' | 'pending'>('all');
  const [offset, setOffset] = useState(0);
  const [expandedPostIds, setExpandedPostIds] = useState<Set<number>>(new Set());
  const [busyPostId, setBusyPostId] = useState<number | null>(null);
  const [busyAction, setBusyAction] = useState<'toggle' | 'delete' | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadPosts = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPosts({
        limit: PAGE_SIZE,
        offset,
        source: sourceFilter === 'all' ? undefined : sourceFilter,
        is_analyzed:
          statusFilter === 'all' ? undefined : statusFilter === 'analyzed',
        search: debouncedSearch || undefined,
      });
      setPosts(res.data);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar raw_posts');
    } finally {
      setLoading(false);
    }
  }, [offset, sourceFilter, statusFilter, debouncedSearch]);

  useEffect(() => {
    void loadPosts();
  }, [loadPosts, refreshSignal]);

  const toggleExpand = (id: number) => {
    setExpandedPostIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleToggleAnalyzed = async (post: RawPostItem, nextAnalyzed: boolean) => {
    setBusyPostId(post.id);
    setBusyAction('toggle');
    setActionError(null);
    setConfirmDeleteId((prev) => (prev === post.id ? null : prev));

    try {
      const res = await updateRawPostAnalyzed(post.id, nextAnalyzed);
      const hiddenByStatusFilter =
        (statusFilter === 'pending' && res.data.is_analyzed) ||
        (statusFilter === 'analyzed' && !res.data.is_analyzed);

      if (hiddenByStatusFilter) {
        setPosts((prev) => prev.filter((item) => item.id !== post.id));
        setTotal((prev) => Math.max(0, prev - 1));
        if (posts.length <= 1 && offset > 0) {
          setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
        }
      } else {
        setPosts((prev) =>
          prev.map((item) => (item.id === post.id ? res.data : item))
        );
      }

      onPostsMutated?.();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : `Gagal mengubah status post #${post.id}`
      );
    } finally {
      setBusyPostId(null);
      setBusyAction(null);
    }
  };

  const handleDeletePost = async (post: RawPostItem) => {
    setBusyPostId(post.id);
    setBusyAction('delete');
    setActionError(null);

    try {
      await deleteRawPost(post.id);
      setConfirmDeleteId((prev) => (prev === post.id ? null : prev));
      setPosts((prev) => prev.filter((item) => item.id !== post.id));
      setTotal((prev) => Math.max(0, prev - 1));
      if (posts.length <= 1 && offset > 0) {
        setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
      }
      onPostsMutated?.();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : `Gagal menghapus post #${post.id}`
      );
    } finally {
      setBusyPostId(null);
      setBusyAction(null);
    }
  };

  const hasPrev = offset > 0;
  const hasNext = offset + posts.length < total;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = offset + posts.length;

  return (
    <div className="space-y-5">
      {/* Filter & Search Bar */}
      <NeoCard padding="md" className="space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A6A4B0]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Cari isi komentar, #ID, external ID, atau URL sumber..."
              aria-label="Cari Raw Posts"
              className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] py-2.5 pl-10 pr-4 text-sm text-[#F2EFE9] placeholder-[#A6A4B0] outline-none focus:border-[#5ED3C6]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <NeoButton
              variant="surface"
              size="sm"
              onClick={() => void loadPosts()}
              disabled={loading}
              leftIcon={
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                  strokeWidth={2.5}
                />
              }
            >
              Muat Ulang
            </NeoButton>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
              Sumber:
            </span>
            {[
              { id: 'all', label: 'Semua' },
              { id: 'playstore', label: 'Play Store' },
              { id: 'reddit', label: 'Reddit' },
              { id: 'threads', label: 'Threads' },
              { id: 'x', label: 'X' },
            ].map((item) => {
              const active = sourceFilter === item.id;
              return (
                <NeoBadge
                  key={item.id}
                  variant={active ? 'yellow' : 'muted'}
                  elevated={active}
                  active={active}
                  onClick={() => {
                    setSourceFilter(item.id);
                    setOffset(0);
                  }}
                >
                  {item.label}
                </NeoBadge>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
              Status:
            </span>
            <NeoBadge
              variant={statusFilter === 'all' ? 'yellow' : 'muted'}
              elevated={statusFilter === 'all'}
              active={statusFilter === 'all'}
              onClick={() => {
                setStatusFilter('all');
                setOffset(0);
              }}
            >
              Semua
            </NeoBadge>
            <NeoBadge
              variant={statusFilter === 'analyzed' ? 'mint' : 'muted'}
              elevated={statusFilter === 'analyzed'}
              active={statusFilter === 'analyzed'}
              onClick={() => {
                setStatusFilter('analyzed');
                setOffset(0);
              }}
            >
              Analyzed
            </NeoBadge>
            <NeoBadge
              variant={statusFilter === 'pending' ? 'yellow' : 'muted'}
              elevated={statusFilter === 'pending'}
              active={statusFilter === 'pending'}
              onClick={() => {
                setStatusFilter('pending');
                setOffset(0);
              }}
            >
              Pending
            </NeoBadge>
          </div>
        </div>
      </NeoCard>

      {/* Responsive Dark Neo-Brutalist Table */}
      <NeoCard padding="none">
        {actionError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 border-b-2 border-[#0B0B0F] bg-[#15151A] px-4 py-2.5 text-xs font-semibold text-[#F07178]"
          >
            <span>{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              aria-label="Tutup pesan error aksi"
              className="rounded-lg border border-[#0B0B0F] bg-[#262630] px-2 py-0.5 text-[#F2EFE9] hover:text-[#F4D35E]"
            >
              Tutup
            </button>
          </div>
        ) : null}

        {error ? (
          <div role="alert" className="p-6 text-sm font-semibold text-[#F07178]">
            {error}
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label="Tabel Raw Posts"
            className="max-h-[620px] overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F4D35E]"
          >
            <table className="w-full min-w-[880px] border-separate border-spacing-0 text-left text-sm">
              <thead className="sticky top-0 z-10 bg-[#15151A]">
                <tr>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    ID
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Sumber
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Komentar / Postingan
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Skor
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Tanggal
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Status
                  </th>
                  <th className="border-b-2 border-[#0B0B0F] px-4 py-3 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
                    Aksi
                  </th>
                </tr>
              </thead>

              <tbody>
                {loading && posts.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-sm text-[#A6A4B0]">
                      Memuat data raw_posts...
                    </td>
                  </tr>
                ) : posts.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center">
                      <div className="flex flex-col items-center gap-2 text-[#A6A4B0]">
                        <Table2 className="h-6 w-6 text-[#5ED3C6]" aria-hidden="true" />
                        <p className="font-semibold text-[#F2EFE9]">Tidak ada raw_posts ditemukan</p>
                        <p className="text-xs">
                          Jalankan scraper di tab Scrape &amp; Console atau ubah filter pencarian.
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  posts.map((post) => {
                    const safeUrl = getSafeExternalUrl(post.url);
                    const isPlayStore = post.source === 'playstore';
                    const isLong = post.content.length > 180;
                    const isExpanded = expandedPostIds.has(post.id);
                    const isBusy = busyPostId === post.id;
                    const isConfirmingDelete = confirmDeleteId === post.id;

                    return (
                      <tr
                        key={post.id}
                        className="transition-colors hover:bg-[#1C1C22]"
                      >
                        <td className="border-b border-[#0B0B0F] px-4 py-3.5 align-top font-mono text-xs text-[#A6A4B0]">
                          #{post.id}
                        </td>
                        <td className="border-b border-[#0B0B0F] px-4 py-3.5 align-top">
                          <NeoBadge
                            variant={getSourceBadgeVariant(post.source)}
                            size="xs"
                            elevated={false}
                          >
                            {formatSourceLabel(post.source)}
                          </NeoBadge>
                        </td>
                        <td className="max-w-md border-b border-[#0B0B0F] px-4 py-3.5 align-top">
                          <p
                            className={`text-sm leading-relaxed text-[#F2EFE9] ${
                              isLong && !isExpanded ? 'line-clamp-3' : ''
                            }`}
                          >
                            {post.content}
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
                            {isLong ? (
                              <button
                                type="button"
                                onClick={() => toggleExpand(post.id)}
                                className="font-bold text-[#F4D35E] hover:underline"
                              >
                                {isExpanded ? 'Ringkas' : 'Lihat selengkapnya'}
                              </button>
                            ) : null}
                            {safeUrl ? (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-semibold text-[#5ED3C6] hover:underline"
                              >
                                <span>Sumber Asli</span>
                                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                              </a>
                            ) : null}
                          </div>
                        </td>
                        <td className="border-b border-[#0B0B0F] px-4 py-3.5 align-top font-mono text-xs font-bold text-[#F4D35E]">
                          {post.rating_or_score !== null
                            ? isPlayStore
                              ? `★ ${post.rating_or_score}`
                              : `▲ ${post.rating_or_score}`
                            : '—'}
                        </td>
                        <td className="whitespace-nowrap border-b border-[#0B0B0F] px-4 py-3.5 align-top text-xs text-[#A6A4B0]">
                          {formatShortDate(post.posted_at)}
                        </td>
                        <td className="border-b border-[#0B0B0F] px-4 py-3.5 align-top">
                          <NeoBadge
                            variant={post.is_analyzed ? 'mint' : 'yellow'}
                            size="xs"
                            elevated={false}
                          >
                            {post.is_analyzed ? 'Analyzed' : 'Pending'}
                          </NeoBadge>
                        </td>
                        <td className="whitespace-nowrap border-b border-[#0B0B0F] px-4 py-3.5 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isConfirmingDelete ? (
                              <>
                                <NeoButton
                                  variant="coral"
                                  size="sm"
                                  disabled={isBusy}
                                  loading={isBusy && busyAction === 'delete'}
                                  onClick={() => void handleDeletePost(post)}
                                  leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
                                  className="px-2.5 py-1 text-xs"
                                >
                                  Yakin?
                                </NeoButton>
                                <NeoButton
                                  variant="surface"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => setConfirmDeleteId(null)}
                                  leftIcon={<X className="h-3.5 w-3.5" strokeWidth={2.5} />}
                                  className="px-2.5 py-1 text-xs"
                                >
                                  Batal
                                </NeoButton>
                              </>
                            ) : (
                              <>
                                {!post.is_analyzed ? (
                                  <NeoButton
                                    variant="mint"
                                    size="sm"
                                    disabled={isBusy}
                                    loading={isBusy && busyAction === 'toggle'}
                                    aria-label={`Skip post #${post.id}`}
                                    title="Tandai selesai tanpa analisis AI"
                                    onClick={() => void handleToggleAnalyzed(post, true)}
                                    leftIcon={
                                      <SkipForward className="h-3.5 w-3.5" strokeWidth={2.5} />
                                    }
                                    className="px-2.5 py-1 text-xs"
                                  >
                                    Skip
                                  </NeoButton>
                                ) : (
                                  <NeoButton
                                    variant="surface"
                                    size="sm"
                                    disabled={isBusy}
                                    loading={isBusy && busyAction === 'toggle'}
                                    aria-label={`Antrekan ulang post #${post.id}`}
                                    title="Kembalikan ke antrean Pending"
                                    onClick={() => void handleToggleAnalyzed(post, false)}
                                    leftIcon={
                                      <RotateCcw className="h-3.5 w-3.5" strokeWidth={2.5} />
                                    }
                                    className="px-2.5 py-1 text-xs"
                                  >
                                    Antrekan
                                  </NeoButton>
                                )}
                                <NeoButton
                                  variant="slate"
                                  size="sm"
                                  disabled={isBusy}
                                  aria-label={`Hapus post #${post.id}`}
                                  title="Hapus raw post"
                                  onClick={() => setConfirmDeleteId(post.id)}
                                  leftIcon={
                                    <Trash2
                                      className="h-3.5 w-3.5 text-[#F07178]"
                                      strokeWidth={2.5}
                                    />
                                  }
                                  className="px-2.5 py-1 text-xs text-[#F07178]"
                                >
                                  Hapus
                                </NeoButton>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-[#0B0B0F] bg-[#15151A] px-4 py-3">
          <div className="font-mono text-xs text-[#A6A4B0]">
            Menampilkan <span className="font-bold text-[#F2EFE9]">{rangeStart}–{rangeEnd}</span>{' '}
            dari <span className="font-bold text-[#F2EFE9]">{total}</span> raw posts
          </div>

          <div className="flex items-center gap-2">
            <NeoButton
              variant="surface"
              size="sm"
              disabled={!hasPrev || loading}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              leftIcon={<ChevronLeft className="h-3.5 w-3.5" strokeWidth={2.5} />}
            >
              Sebelumnya
            </NeoButton>
            <NeoButton
              variant="surface"
              size="sm"
              disabled={!hasNext || loading}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              rightIcon={<ChevronRight className="h-3.5 w-3.5" strokeWidth={2.5} />}
            >
              Berikutnya
            </NeoButton>
          </div>
        </div>
      </NeoCard>
    </div>
  );
}
