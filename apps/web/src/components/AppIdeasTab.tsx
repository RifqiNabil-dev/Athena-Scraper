import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Clock,
  Database,
  Flame,
  Lightbulb,
  MessageSquareQuote,
  Search,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import {
  formatIdeaStatusLabel,
  type AnalyzeStatusPayload,
  type AppIdeaItem,
  type HealthPayload,
} from '../lib/api';
import { IdeaDetailModal } from './IdeaDetailModal';
import { NeoBadge, NeoButton, NeoCard, NeoProgress, type NeoBadgeVariant } from './ui';

export interface AppIdeasTabProps {
  ideas: AppIdeaItem[];
  categories: string[];
  health: HealthPayload | null;
  analyzeStatus: AnalyzeStatusPayload | null;
  loading: boolean;
  onIdeaUpdated: (updated: AppIdeaItem) => void;
  onNavigateToConsole: () => void;
}

type SortOption = 'avg_urgency' | 'evidence_count';

function getIdeaStatusVariant(status: string): NeoBadgeVariant {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'validated' || normalized === 'saved') return 'mint';
  if (normalized === 'archived') return 'muted';
  return 'yellow';
}

export function AppIdeasTab({
  ideas,
  categories,
  health,
  analyzeStatus,
  loading,
  onIdeaUpdated,
  onNavigateToConsole,
}: AppIdeasTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [selectedStatus, setSelectedStatus] = useState<string>('all');
  const [sortBy, setSortBy] = useState<SortOption>('avg_urgency');
  const [activeIdeaId, setActiveIdeaId] = useState<number | null>(null);

  const totalRawPosts = analyzeStatus
    ? analyzeStatus.pendingPosts + analyzeStatus.analyzedPosts
    : (health?.counts.posts ?? 0);
  const pendingAnalysis = analyzeStatus?.pendingPosts ?? 0;
  const totalPainPoints = analyzeStatus?.painPointsCount ?? health?.counts.pain_points ?? 0;
  const totalAppIdeas = analyzeStatus?.appIdeasCount ?? health?.counts.ideas ?? ideas.length;

  const availableCategories = useMemo(() => {
    const set = new Set<string>(categories);
    for (const idea of ideas) {
      for (const cat of idea.categories) {
        if (cat) set.add(cat);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [categories, ideas]);

  const filteredIdeas = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    return ideas
      .filter((idea) => {
        if (selectedCategory !== 'all' && !idea.categories.includes(selectedCategory)) {
          return false;
        }
        if (selectedStatus !== 'all') {
          const normalized = idea.status.trim().toLowerCase();
          if (selectedStatus === 'validated') {
            if (normalized !== 'validated' && normalized !== 'saved') return false;
          } else if (normalized !== selectedStatus) {
            return false;
          }
        }
        if (!q) return true;
        return (
          idea.title.toLowerCase().includes(q) ||
          idea.target_user.toLowerCase().includes(q) ||
          idea.problem_statement.toLowerCase().includes(q) ||
          idea.proposed_solution.toLowerCase().includes(q) ||
          idea.categories.some((c) => c.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (sortBy === 'evidence_count') {
          if (b.evidence_count !== a.evidence_count) {
            return b.evidence_count - a.evidence_count;
          }
          return b.avg_urgency - a.avg_urgency;
        }
        if (b.avg_urgency !== a.avg_urgency) {
          return b.avg_urgency - a.avg_urgency;
        }
        return b.evidence_count - a.evidence_count;
      });
  }, [ideas, searchQuery, selectedCategory, selectedStatus, sortBy]);

  const activeIdea = useMemo(
    () => ideas.find((item) => item.id === activeIdeaId) ?? null,
    [ideas, activeIdeaId]
  );

  const hasFilters =
    searchQuery.trim().length > 0 || selectedCategory !== 'all' || selectedStatus !== 'all';

  return (
    <div className="space-y-6">
      {/* Row 1: Summary Stat Cards */}
      <section aria-label="Ringkasan Statistik" className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatSummaryCard
          label="Total Raw Posts"
          value={totalRawPosts}
          badgeVariant="mint"
          icon={<Database className="h-4 w-4 text-[#5ED3C6]" />}
          subtext="Komentar & post tersimpan"
        />
        <StatSummaryCard
          label="Pending Analysis"
          value={pendingAnalysis}
          badgeVariant="yellow"
          icon={<Clock className="h-4 w-4 text-[#F4D35E]" />}
          subtext={pendingAnalysis > 0 ? 'Siap dianalisis Gemini Web' : 'Semua post sudah dianalisis'}
        />
        <StatSummaryCard
          label="Pain Points"
          value={totalPainPoints}
          badgeVariant="pink"
          icon={<Flame className="h-4 w-4 text-[#F2B5C4]" />}
          subtext="Keluhan nyata terekstrak"
        />
        <StatSummaryCard
          label="App Ideas"
          value={totalAppIdeas}
          badgeVariant="lavender"
          icon={<Lightbulb className="h-4 w-4 text-[#B49BF7]" />}
          subtext="Peluang aplikasi terkumpul"
        />
      </section>

      {/* Row 2: Search, Category Pills & Sort Bar */}
      <NeoCard padding="md" className="space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A6A4B0]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Cari judul ide, target user, masalah, atau solusi..."
              aria-label="Cari App Ideas"
              className="w-full rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] py-2.5 pl-10 pr-4 text-sm text-[#F2EFE9] placeholder-[#A6A4B0] outline-none transition-colors focus:border-[#F4D35E]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-2 text-xs font-bold text-[#A6A4B0]">
              <span>Status:</span>
              <select
                value={selectedStatus}
                onChange={(event) => setSelectedStatus(event.target.value)}
                aria-label="Filter status ide"
                className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#F4D35E]"
              >
                <option value="all">Semua Status</option>
                <option value="new">New</option>
                <option value="validated">Validated</option>
                <option value="archived">Archived</option>
              </select>
            </label>

            <label className="inline-flex items-center gap-2 text-xs font-bold text-[#A6A4B0]">
              <SlidersHorizontal className="h-3.5 w-3.5 text-[#5ED3C6]" aria-hidden="true" />
              <span>Urutkan:</span>
              <select
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as SortOption)}
                aria-label="Urutkan App Ideas"
                className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] px-3 py-2 text-xs font-bold text-[#F2EFE9] outline-none focus:border-[#5ED3C6]"
              >
                <option value="avg_urgency">Urgensi Tertinggi (avg_urgency)</option>
                <option value="evidence_count">Bukti Terbanyak (evidence_count)</option>
              </select>
            </label>
          </div>
        </div>

        {/* Category Pill Badges */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-xs font-bold uppercase tracking-wider text-[#A6A4B0]">
            Kategori:
          </span>
          <NeoBadge
            variant={selectedCategory === 'all' ? 'yellow' : 'muted'}
            elevated={selectedCategory === 'all'}
            active={selectedCategory === 'all'}
            onClick={() => setSelectedCategory('all')}
          >
            Semua ({ideas.length})
          </NeoBadge>
          {availableCategories.map((category) => {
            const isSelected = selectedCategory === category;
            return (
              <NeoBadge
                key={category}
                variant={isSelected ? 'yellow' : 'slate'}
                elevated={isSelected}
                active={isSelected}
                onClick={() => setSelectedCategory(category)}
              >
                #{category}
              </NeoBadge>
            );
          })}
        </div>
      </NeoCard>

      {/* Row 3: App Ideas Card Grid */}
      {loading && ideas.length === 0 ? (
        <NeoCard padding="lg" className="text-center text-sm text-[#A6A4B0]">
          Memuat daftar App Ideas dari SQLite...
        </NeoCard>
      ) : filteredIdeas.length === 0 ? (
        <NeoCard padding="lg" className="flex flex-col items-center justify-center gap-4 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#B49BF7] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]">
            <Sparkles className="h-7 w-7" strokeWidth={2.5} aria-hidden="true" />
          </div>
          <div className="max-w-md space-y-1">
            <h2 className="text-lg font-bold text-[#F2EFE9]">
              {hasFilters ? 'Tidak ada ide yang cocok dengan filter' : 'Belum ada App Ideas'}
            </h2>
            <p className="text-sm text-[#A6A4B0]">
              {hasFilters
                ? 'Coba ubah kata kunci pencarian, kategori, atau status untuk melihat ide lainnya.'
                : 'Mulai dengan scraping ulasan Play Store / Reddit, lalu jalankan AI Analyzer (Gemini Web) untuk mengekstrak ide aplikasi.'}
            </p>
          </div>
          {hasFilters ? (
            <NeoButton
              variant="yellow"
              size="sm"
              onClick={() => {
                setSearchQuery('');
                setSelectedCategory('all');
                setSelectedStatus('all');
              }}
            >
              Reset Filter
            </NeoButton>
          ) : (
            <NeoButton
              variant="coral"
              size="md"
              onClick={onNavigateToConsole}
              rightIcon={<ArrowRight className="h-4 w-4" strokeWidth={2.5} />}
            >
              Buka Scrape &amp; Console
            </NeoButton>
          )}
        </NeoCard>
      ) : (
        <section
          aria-label="Daftar Ide Aplikasi"
          className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3"
        >
          {filteredIdeas.map((idea) => (
            <NeoCard
              key={idea.id}
              as="article"
              interactive
              onClick={() => setActiveIdeaId(idea.id)}
              aria-label={`Buka detail ide ${idea.title}`}
              className="flex h-full flex-col justify-between gap-4"
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <NeoBadge
                    variant={getIdeaStatusVariant(idea.status)}
                    size="xs"
                    elevated={false}
                  >
                    {formatIdeaStatusLabel(idea.status)}
                  </NeoBadge>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {idea.categories.slice(0, 2).map((cat) => (
                      <NeoBadge key={cat} variant="pink" size="xs" elevated={false}>
                        #{cat}
                      </NeoBadge>
                    ))}
                    {idea.categories.length > 2 ? (
                      <NeoBadge variant="muted" size="xs" elevated={false}>
                        +{idea.categories.length - 2}
                      </NeoBadge>
                    ) : null}
                  </div>
                </div>

                <div>
                  <h2 className="text-lg font-bold leading-snug text-[#F2EFE9]">{idea.title}</h2>
                  <p className="mt-1.5 flex items-center gap-1.5 text-xs font-medium text-[#A6A4B0]">
                    <Users className="h-3.5 w-3.5 shrink-0 text-[#5ED3C6]" aria-hidden="true" />
                    <span className="truncate">{idea.target_user}</span>
                  </p>
                </div>

                <p className="line-clamp-2 text-sm leading-relaxed text-[#A6A4B0]">
                  {idea.problem_statement}
                </p>
              </div>

              <div className="space-y-3 border-t-2 border-[#0B0B0F] pt-3">
                <NeoProgress
                  value={idea.avg_urgency}
                  max={5}
                  label="Avg Urgency"
                  size="sm"
                />

                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 rounded-full border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-1 font-mono font-bold text-[#F2EFE9]">
                    <MessageSquareQuote className="h-3.5 w-3.5 text-[#F2B5C4]" aria-hidden="true" />
                    <span>{idea.evidence_count} bukti</span>
                  </span>

                  <span className="inline-flex items-center gap-1 font-bold text-[#F4D35E]">
                    <span>Detail &amp; Kutipan</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </div>
              </div>
            </NeoCard>
          ))}
        </section>
      )}

      <IdeaDetailModal
        idea={activeIdea}
        onClose={() => setActiveIdeaId(null)}
        onIdeaUpdated={onIdeaUpdated}
      />
    </div>
  );
}

function StatSummaryCard({
  label,
  value,
  badgeVariant,
  icon,
  subtext,
}: {
  label: string;
  value: number;
  badgeVariant: NeoBadgeVariant;
  icon: React.ReactNode;
  subtext: string;
}) {
  return (
    <NeoCard padding="sm" className="flex flex-col justify-between gap-3">
      <div className="flex items-center justify-between gap-2">
        <NeoBadge variant={badgeVariant} size="xs" elevated={false}>
          {label}
        </NeoBadge>
        <span aria-hidden="true">{icon}</span>
      </div>
      <div>
        <div className="font-mono text-3xl font-bold tracking-tight text-[#F2EFE9]">
          {value}
        </div>
        <p className="mt-1 text-[11px] text-[#A6A4B0]">{subtext}</p>
      </div>
    </NeoCard>
  );
}
