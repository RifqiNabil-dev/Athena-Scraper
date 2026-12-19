import {
  Activity,
  CheckCircle2,
  Lightbulb,
  Radar,
  RefreshCw,
  ServerCrash,
  Table2,
  Terminal,
} from 'lucide-react';
import { NeoBadge, NeoButton, NeoCard, NeoTabs, type NeoTabItem } from './ui';

export type DashboardTabId = 'ideas' | 'console' | 'posts';
export type BackendConnectionState = 'checking' | 'connected' | 'error';

export interface HeaderBarProps {
  activeTab: DashboardTabId;
  onTabChange: (tab: DashboardTabId) => void;
  connectionState: BackendConnectionState;
  ideasCount: number;
  pendingCount: number;
  postsCount: number;
  refreshing: boolean;
  onRefresh: () => void;
}

export function HeaderBar({
  activeTab,
  onTabChange,
  connectionState,
  ideasCount,
  pendingCount,
  postsCount,
  refreshing,
  onRefresh,
}: HeaderBarProps) {
  const statusConfig = {
    checking: {
      variant: 'yellow' as const,
      label: 'Checking Backend...',
      icon: <Activity className="h-3.5 w-3.5" strokeWidth={2.5} />,
    },
    connected: {
      variant: 'mint' as const,
      label: 'Backend Online',
      icon: <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2.5} />,
    },
    error: {
      variant: 'coral' as const,
      label: 'Backend Offline',
      icon: <ServerCrash className="h-3.5 w-3.5" strokeWidth={2.5} />,
    },
  }[connectionState];

  const tabs: ReadonlyArray<NeoTabItem<DashboardTabId>> = [
    {
      id: 'ideas',
      label: 'App Ideas',
      icon: <Lightbulb className="h-4 w-4" strokeWidth={2.5} />,
      badge: ideasCount,
    },
    {
      id: 'console',
      label: 'Scrape & Console',
      icon: <Terminal className="h-4 w-4" strokeWidth={2.5} />,
      badge: pendingCount > 0 ? `${pendingCount} pending` : undefined,
    },
    {
      id: 'posts',
      label: 'Raw Posts',
      icon: <Table2 className="h-4 w-4" strokeWidth={2.5} />,
      badge: postsCount,
    },
  ];

  return (
    <header className="space-y-4">
      <NeoCard padding="md" className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3.5">
          <div
            data-testid="brand-icon-box"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#F07178] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]"
          >
            <Radar className="h-6 w-6" strokeWidth={2.5} aria-hidden="true" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold tracking-tight text-[#F2EFE9] sm:text-[26px]">
                Athena Scraper
              </h1>
              <NeoBadge variant="pink" size="xs" elevated={false}>
                Local AI • Zero API Key
              </NeoBadge>
            </div>
            <p className="mt-0.5 text-xs text-[#A6A4B0] sm:text-sm">
              Discovery pain points Play Store &amp; Reddit + automasi Gemini Web Playwright
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div role="status" aria-live="polite">
            <NeoBadge variant={statusConfig.variant} icon={statusConfig.icon}>
              {statusConfig.label}
            </NeoBadge>
          </div>

          <NeoButton
            variant="surface"
            size="sm"
            onClick={onRefresh}
            disabled={refreshing}
            leftIcon={
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
                strokeWidth={2.5}
              />
            }
          >
            Refresh
          </NeoButton>
        </div>
      </NeoCard>

      <nav aria-label="Navigasi Halaman Utama">
        <NeoTabs
          tabs={tabs}
          activeTab={activeTab}
          onChange={onTabChange}
          ariaLabel="Halaman Dashboard Athena Scraper"
        />
      </nav>
    </header>
  );
}
