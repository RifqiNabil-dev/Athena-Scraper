import { useCallback, useEffect, useState } from 'react';
import { AppIdeasTab } from './components/AppIdeasTab';
import {
  HeaderBar,
  type BackendConnectionState,
  type DashboardTabId,
} from './components/HeaderBar';
import { RawPostsTab } from './components/RawPostsTab';
import { ScrapeConsoleTab } from './components/ScrapeConsoleTab';
import { useLiveLogs } from './hooks/useLiveLogs';
import {
  fetchAnalyzeStatus,
  fetchHealth,
  fetchIdeas,
  fetchScheduler,
  fetchSocialStatus,
  type AnalyzeStatusPayload,
  type AppIdeaItem,
  type HealthPayload,
  type SchedulerStatePayload,
  type SocialStatusPayload,
} from './lib/api';

export default function App() {
  const [activeTab, setActiveTab] = useState<DashboardTabId>('ideas');
  const [connectionState, setConnectionState] = useState<BackendConnectionState>('checking');
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [analyzeStatus, setAnalyzeStatus] = useState<AnalyzeStatusPayload | null>(null);
  const [socialStatus, setSocialStatus] = useState<SocialStatusPayload | null>(null);
  const [schedulerState, setSchedulerState] = useState<SchedulerStatePayload | null>(null);
  const [ideas, setIdeas] = useState<AppIdeaItem[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [postsRefreshSignal, setPostsRefreshSignal] = useState(0);

  const refreshDashboard = useCallback(async (isInitial = false) => {
    if (isInitial) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }

    try {
      const [healthRes, statusRes, socialRes, schedulerRes, ideasRes] = await Promise.all([
        fetchHealth(),
        fetchAnalyzeStatus(),
        fetchSocialStatus(),
        fetchScheduler(),
        fetchIdeas({ limit: 200 }),
      ]);

      setHealth(healthRes);
      setAnalyzeStatus(statusRes);
      setSocialStatus(socialRes);
      setSchedulerState(schedulerRes);
      setIdeas(ideasRes.data);
      setCategories(ideasRes.categories);
      setConnectionState('connected');
      setPostsRefreshSignal((prev) => prev + 1);
    } catch {
      setConnectionState('error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshDashboard(true);
  }, [refreshDashboard]);

  const { logs, connectionState: sseState, clearLogs } = useLiveLogs({
    onDataChange: () => {
      void refreshDashboard(false);
    },
  });

  const handleIdeaUpdated = useCallback((updated: AppIdeaItem) => {
    setIdeas((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const totalPostsCount = analyzeStatus
    ? analyzeStatus.pendingPosts + analyzeStatus.analyzedPosts
    : (health?.counts.posts ?? 0);

  return (
    <div className="min-h-screen bg-[#1C1C22] px-4 py-6 text-[#F2EFE9] sm:px-6 lg:px-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <HeaderBar
          activeTab={activeTab}
          onTabChange={setActiveTab}
          connectionState={connectionState}
          ideasCount={ideas.length}
          pendingCount={analyzeStatus?.pendingPosts ?? 0}
          postsCount={totalPostsCount}
          refreshing={refreshing}
          onRefresh={() => void refreshDashboard(false)}
        />

        <main>
          {activeTab === 'ideas' ? (
            <div role="tabpanel" aria-labelledby="neo-tab-ideas">
              <AppIdeasTab
                ideas={ideas}
                categories={categories}
                health={health}
                analyzeStatus={analyzeStatus}
                loading={loading}
                onIdeaUpdated={handleIdeaUpdated}
                onNavigateToConsole={() => setActiveTab('console')}
              />
            </div>
          ) : activeTab === 'console' ? (
            <div role="tabpanel" aria-labelledby="neo-tab-console">
              <ScrapeConsoleTab
                analyzeStatus={analyzeStatus}
                socialStatus={socialStatus}
                schedulerState={schedulerState}
                logs={logs}
                sseState={sseState}
                onClearLogs={clearLogs}
                onRefreshData={() => void refreshDashboard(false)}
                onSchedulerUpdated={setSchedulerState}
              />
            </div>
          ) : (
            <div role="tabpanel" aria-labelledby="neo-tab-posts">
              <RawPostsTab
                refreshSignal={postsRefreshSignal}
                onPostsMutated={() => void refreshDashboard(false)}
              />
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
