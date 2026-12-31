export interface HealthPayload {
  status: string;
  service: string;
  env: string;
  timestamp: string;
  database: {
    connected: boolean;
  };
  counts: {
    jobs: number;
    posts: number;
    pain_points: number;
    ideas: number;
  };
}

export type SocialPlatform = 'threads' | 'x';
export type SocialLoginPlatform = SocialPlatform | 'reddit';
export type PlayStoreSort = 'newest' | 'helpfulness' | 'rating';
export type RedditSort = 'relevance' | 'hot' | 'top' | 'new' | 'comments';
export type RedditTimeFilter = 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
export type ThreadsSort = 'recent' | 'top';
export type XSort = 'latest' | 'top';
export type SocialSort = ThreadsSort | XSort;
export type XTimeFilter = 'all' | 'day' | 'week' | 'month' | 'year';

export interface SocialProfileInfo {
  platform: SocialLoginPlatform;
  exists: boolean;
  initialized: boolean;
  path: string;
  loginCommand: string;
}

export interface SocialStatusPayload {
  maxItemsCap: number;
  profiles: Record<SocialLoginPlatform, SocialProfileInfo>;
  threads: SocialProfileInfo;
  x: SocialProfileInfo;
  reddit?: SocialProfileInfo;
  browserLock: {
    locked: boolean;
    activeHolder: string | null;
    queueLength: number;
  };
}

export type SchedulerSource = 'playstore' | 'reddit' | 'threads' | 'x';
export type SchedulerRunStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface SchedulerConfig {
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
  lastRunAt: string | null;
  lastRunStatus: SchedulerRunStatus;
  lastRunSummary: string | null;
  lastScrapeJobId: number | null;
  lastAnalyzeJobId: number | null;
  updatedAt: string;
}

export interface SchedulerRuntimeInfo {
  taskScheduled: boolean;
  isRunning: boolean;
  nextRunAt: string | null;
  configPath: string;
  browserLock: {
    locked: boolean;
    activeHolder: string | null;
    activeSince?: string | null;
    queueLength: number;
  };
}

export interface SchedulerStatePayload {
  data: SchedulerConfig;
  runtime: SchedulerRuntimeInfo;
}

export type UpdateSchedulerInput = Partial<
  Pick<
    SchedulerConfig,
    | 'enabled'
    | 'cronExpression'
    | 'timezone'
    | 'source'
    | 'target'
    | 'playstoreMode'
    | 'playstoreSort'
    | 'minRating'
    | 'maxRating'
    | 'lang'
    | 'country'
    | 'redditSubreddits'
    | 'redditSort'
    | 'redditTimeFilter'
    | 'threadsSort'
    | 'xSort'
    | 'xTimeFilter'
    | 'maxItems'
    | 'skipExisting'
    | 'earlyStopOnDuplicates'
    | 'autoAnalyze'
    | 'analyzeLimit'
  >
>;

export interface AnalyzeStatusPayload {
  pendingPosts: number;
  analyzedPosts: number;
  painPointsCount: number;
  appIdeasCount: number;
  profileExists: boolean;
  geminiProfile: {
    exists: boolean;
    initialized: boolean;
    path: string;
  };
  browserLock: {
    locked: boolean;
    activeHolder: string | null;
    queueLength: number;
  };
}

export interface PainPointItem {
  id: number;
  raw_post_id: number;
  problem_summary: string;
  category: string;
  urgency_score: number;
  willingness_to_pay_signal: string;
}

export interface RawPostItem {
  id: number;
  job_id: number | null;
  source: string;
  external_id: string;
  url: string;
  content: string;
  rating_or_score: number | null;
  posted_at: string | null;
  is_analyzed: boolean;
}

export interface SourcePostWithPainPoints extends RawPostItem {
  pain_points: PainPointItem[];
}

export interface AppIdeaItem {
  id: number;
  title: string;
  target_user: string;
  problem_statement: string;
  proposed_solution: string;
  evidence_count: number;
  avg_urgency: number;
  source_post_ids_json: string;
  status: string;
  source_post_ids: number[];
  categories: string[];
}

export interface AppIdeaDetail extends AppIdeaItem {
  pain_points: PainPointItem[];
  source_posts: SourcePostWithPainPoints[];
}

export interface ScrapeJobItem {
  id: number;
  source: string;
  query_or_target: string;
  status: string;
  items_found: number;
  created_at: string;
  finished_at: string | null;
}

export interface PlayStoreRunInput {
  source: 'playstore';
  target: string;
  mode?: 'auto' | 'appId' | 'search';
  sort?: PlayStoreSort;
  lang?: string;
  country?: string;
  minRating?: number;
  maxRating?: number;
  maxItems?: number;
  maxApps?: number;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
}

export interface RedditRunInput {
  source: 'reddit';
  subreddits?: string;
  keywords?: string;
  sort?: RedditSort;
  timeFilter?: RedditTimeFilter;
  maxItems?: number;
  headless?: boolean;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
}

export interface ThreadsRunInput {
  source: 'threads';
  keyword: string;
  sort?: ThreadsSort;
  maxItems?: number;
  headless?: boolean;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
}

export interface XRunInput {
  source: 'x';
  keyword: string;
  sort?: XSort;
  timeFilter?: XTimeFilter;
  maxItems?: number;
  headless?: boolean;
  skipExisting?: boolean;
  earlyStopOnDuplicates?: boolean;
}

export type SocialRunInput = ThreadsRunInput | XRunInput;

export type RunJobPayload = PlayStoreRunInput | RedditRunInput | SocialRunInput;

export interface GeneratePromptResult {
  prompt: string;
  postCount: number;
  postIds: number[];
  existingIdeaTitles: string[];
  limit: number;
  trimmedByCharBudget?: boolean;
  totalPostsChars?: number;
  totalActiveIdeasInDb?: number;
}

export interface ImportAnalysisSummary {
  processedPostsRequested: number;
  postsMarkedAnalyzed: number;
  painPointsInserted: number;
  appIdeasCreated: number;
  appIdeasUpdated: number;
  skippedUnknownPostIds: number;
}

export interface AnalysisImportIssue {
  path: string;
  message: string;
}

export interface LiveLogEntry {
  id: number;
  jobId: number | null;
  source: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

export interface JobStatusEvent {
  jobId: number;
  source: string;
  status: 'running' | 'completed' | 'failed';
  items_found: number;
  inserted_count?: number;
  duplicate_count?: number;
  stopped_early?: boolean;
  error?: string;
  finished_at: string | null;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly issues?: AnalysisImportIssue[];
  public readonly fieldErrors?: Record<string, string[] | undefined>;

  constructor(
    message: string,
    status: number,
    options?: {
      code?: string;
      issues?: AnalysisImportIssue[];
      fieldErrors?: Record<string, string[] | undefined>;
    }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = options?.code;
    this.issues = options?.issues;
    this.fieldErrors = options?.fieldErrors;
  }
}

interface RawErrorBody {
  error?: string;
  code?: string;
  issues?: AnalysisImportIssue[];
  details?: {
    formErrors?: string[];
    fieldErrors?: Record<string, string[] | undefined>;
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errBody = (parsed && typeof parsed === 'object' ? parsed : {}) as RawErrorBody;
    const issuesFromDetails: AnalysisImportIssue[] = [];

    if (errBody.details?.fieldErrors) {
      for (const [field, messages] of Object.entries(errBody.details.fieldErrors)) {
        if (!messages) continue;
        for (const msg of messages) {
          issuesFromDetails.push({ path: field, message: msg });
        }
      }
    }
    if (errBody.details?.formErrors) {
      for (const msg of errBody.details.formErrors) {
        issuesFromDetails.push({ path: '(form)', message: msg });
      }
    }

    const issues =
      Array.isArray(errBody.issues) && errBody.issues.length > 0
        ? errBody.issues
        : issuesFromDetails.length > 0
          ? issuesFromDetails
          : undefined;

    throw new ApiError(
      errBody.error || `HTTP ${response.status} ${response.statusText}`,
      response.status,
      {
        code: errBody.code,
        issues,
        fieldErrors: errBody.details?.fieldErrors,
      }
    );
  }

  return parsed as T;
}

export function fetchHealth(): Promise<HealthPayload> {
  return requestJson<HealthPayload>('/api/health');
}

export function fetchAnalyzeStatus(): Promise<AnalyzeStatusPayload> {
  return requestJson<AnalyzeStatusPayload>('/api/analyze/status');
}

export function fetchSocialStatus(): Promise<SocialStatusPayload> {
  return requestJson<SocialStatusPayload>('/api/social/status');
}

export function fetchScheduler(): Promise<SchedulerStatePayload> {
  return requestJson<SchedulerStatePayload>('/api/scheduler');
}

export function updateScheduler(
  payload: UpdateSchedulerInput
): Promise<SchedulerStatePayload> {
  return requestJson<SchedulerStatePayload>('/api/scheduler', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function fetchIdeas(params?: {
  limit?: number;
  status?: string;
}): Promise<{ data: AppIdeaItem[]; total: number; categories: string[] }> {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.status) sp.set('status', params.status);
  const qs = sp.toString();
  return requestJson<{ data: AppIdeaItem[]; total: number; categories: string[] }>(
    `/api/ideas${qs ? `?${qs}` : ''}`
  );
}

export function fetchIdeaDetail(id: number): Promise<{ data: AppIdeaDetail }> {
  return requestJson<{ data: AppIdeaDetail }>(`/api/ideas/${id}`);
}

export function updateIdeaStatus(
  id: number,
  status: string
): Promise<{ data: AppIdeaItem }> {
  return requestJson<{ data: AppIdeaItem }>(`/api/ideas/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}

export function fetchPosts(params?: {
  limit?: number;
  offset?: number;
  source?: string;
  is_analyzed?: boolean;
  search?: string;
}): Promise<{ data: RawPostItem[]; total: number }> {
  const sp = new URLSearchParams();
  if (params?.limit !== undefined) sp.set('limit', String(params.limit));
  if (params?.offset !== undefined) sp.set('offset', String(params.offset));
  if (params?.source) sp.set('source', params.source);
  if (params?.is_analyzed !== undefined) {
    sp.set('is_analyzed', params.is_analyzed ? '1' : '0');
  }
  if (params?.search && params.search.trim()) {
    sp.set('search', params.search.trim());
  }
  const qs = sp.toString();
  return requestJson<{ data: RawPostItem[]; total: number }>(
    `/api/posts${qs ? `?${qs}` : ''}`
  );
}

export function updateRawPostAnalyzed(
  id: number,
  is_analyzed: boolean
): Promise<{ data: RawPostItem }> {
  return requestJson<{ data: RawPostItem }>(`/api/posts/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ is_analyzed }),
  });
}

export function deleteRawPost(id: number): Promise<{ deleted: boolean; id: number }> {
  return requestJson<{ deleted: boolean; id: number }>(`/api/posts/${id}`, {
    method: 'DELETE',
  });
}

export function runScrapeJob(
  payload: RunJobPayload
): Promise<{ jobId: number; status: string; data: ScrapeJobItem }> {
  return requestJson<{ jobId: number; status: string; data: ScrapeJobItem }>(
    '/api/jobs/run',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

export function runGeminiAnalyze(payload: {
  limit: number;
  headless?: boolean;
}): Promise<{
  jobId: number;
  status: string;
  limit: number;
  headless: boolean;
  data: ScrapeJobItem;
}> {
  return requestJson('/api/analyze/run', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function generateAnalysisPrompt(
  limit: number
): Promise<{ data: GeneratePromptResult }> {
  return requestJson<{ data: GeneratePromptResult }>('/api/analyze/generate-prompt', {
    method: 'POST',
    body: JSON.stringify({ limit }),
  });
}

export function importAnalysisJson(
  rawText: string
): Promise<{ data: ImportAnalysisSummary }> {
  return requestJson<{ data: ImportAnalysisSummary }>('/api/analyze/import', {
    method: 'POST',
    body: JSON.stringify({ rawText }),
  });
}

export function getSafeExternalUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function formatSourceLabel(source: string): string {
  const normalized = source.trim().toLowerCase();
  if (normalized === 'playstore') return 'Play Store';
  if (normalized === 'reddit') return 'Reddit';
  if (normalized === 'threads') return 'Threads';
  if (normalized === 'x') return 'X';
  return source;
}

export function getSourceBadgeVariant(
  source: string
): 'mint' | 'coral' | 'lavender' | 'pink' | 'slate' {
  const normalized = source.trim().toLowerCase();
  if (normalized === 'playstore') return 'mint';
  if (normalized === 'reddit') return 'coral';
  if (normalized === 'threads') return 'lavender';
  if (normalized === 'x') return 'pink';
  return 'slate';
}

export function formatIdeaStatusLabel(status: string): string {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'validated') return 'Validated';
  if (normalized === 'archived') return 'Archived';
  if (normalized === 'saved') return 'Saved';
  return 'New';
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}
