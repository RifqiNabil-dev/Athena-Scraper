export type ScrapeSource = 'playstore' | 'reddit' | 'threads' | 'x';

export type LogLevel = 'info' | 'warn' | 'error' | 'success';

export const DEFAULT_EARLY_STOP_DUPLICATES = 12;

export interface ScrapeDedupeStats {
  skippedExisting: number;
  stoppedEarly: boolean;
}

export interface NormalizedRawPost {
  external_id: string;
  url: string;
  content: string;
  rating_or_score: number | null;
  posted_at: string | null;
}

export type ScrapeLogger = (
  message: string,
  level?: LogLevel,
  meta?: Record<string, unknown>
) => void;
