import { useCallback, useEffect, useRef, useState } from 'react';
import type { JobStatusEvent, LiveLogEntry } from '../lib/api';

export type SseConnectionState = 'connecting' | 'connected' | 'reconnecting';

export interface DisplayLogItem {
  key: string;
  id: number | null;
  jobId: number | null;
  source: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  timestamp: string;
  kind: 'log' | 'status';
}

export const MAX_DISPLAY_LOGS = 400;

interface UseLiveLogsOptions {
  onDataChange?: () => void;
}

export function useLiveLogs(options?: UseLiveLogsOptions) {
  const [logs, setLogs] = useState<DisplayLogItem[]>([]);
  const [connectionState, setConnectionState] = useState<SseConnectionState>('connecting');
  const [lastJobEvent, setLastJobEvent] = useState<JobStatusEvent | null>(null);

  const seenLogIdsRef = useRef<Set<number>>(new Set());
  const statusSeqRef = useRef<number>(0);
  const onDataChangeRef = useRef(options?.onDataChange);
  onDataChangeRef.current = options?.onDataChange;

  useEffect(() => {
    let closed = false;
    const source = new EventSource('/api/logs/stream?replay=80');

    source.onopen = () => {
      if (!closed) {
        setConnectionState('connected');
      }
    };

    source.onmessage = (event) => {
      if (closed || !event.data) return;
      try {
        const parsed = JSON.parse(event.data) as
          | ({ type: 'log' } & LiveLogEntry)
          | ({ type: 'status' } & JobStatusEvent);

        if (parsed.type === 'log') {
          if (seenLogIdsRef.current.has(parsed.id)) return;
          seenLogIdsRef.current.add(parsed.id);

          const item: DisplayLogItem = {
            key: `log-${parsed.id}`,
            id: parsed.id,
            jobId: parsed.jobId,
            source: parsed.source,
            level: parsed.level,
            message: parsed.message,
            timestamp: parsed.timestamp,
            kind: 'log',
          };

          setLogs((prev) => {
            const next = [...prev, item];
            return next.length > MAX_DISPLAY_LOGS
              ? next.slice(next.length - MAX_DISPLAY_LOGS)
              : next;
          });

          if (parsed.source === 'gemini-import') {
            onDataChangeRef.current?.();
          }
          return;
        }

        if (parsed.type === 'status') {
          setLastJobEvent(parsed);
          const seq = ++statusSeqRef.current;
          const level: DisplayLogItem['level'] =
            parsed.status === 'completed'
              ? 'success'
              : parsed.status === 'failed'
                ? 'error'
                : 'info';

          const summaryMessage =
            parsed.status === 'completed'
              ? `Status Job #${parsed.jobId} (${parsed.source}): COMPLETED (${parsed.items_found} item${
                  parsed.inserted_count !== undefined
                    ? `, +${parsed.inserted_count} baru, ${parsed.duplicate_count ?? 0} duplikat`
                    : ''
                })`
              : parsed.status === 'failed'
                ? `Status Job #${parsed.jobId} (${parsed.source}): FAILED — ${parsed.error || 'Unknown error'}`
                : `Status Job #${parsed.jobId} (${parsed.source}): RUNNING`;

          const item: DisplayLogItem = {
            key: `status-${parsed.jobId}-${parsed.status}-${seq}`,
            id: null,
            jobId: parsed.jobId,
            source: parsed.source,
            level,
            message: summaryMessage,
            timestamp: parsed.finished_at ?? new Date().toISOString(),
            kind: 'status',
          };

          setLogs((prev) => {
            const next = [...prev, item];
            return next.length > MAX_DISPLAY_LOGS
              ? next.slice(next.length - MAX_DISPLAY_LOGS)
              : next;
          });

          if (parsed.status === 'completed' || parsed.status === 'failed') {
            onDataChangeRef.current?.();
          }
        }
      } catch {
        // Ignore malformed SSE keepalive/event payloads
      }
    };

    source.onerror = () => {
      if (!closed) {
        setConnectionState('reconnecting');
      }
    };

    return () => {
      closed = true;
      source.close();
    };
  }, []);

  const clearLogs = useCallback(() => {
    setLogs([]);
  }, []);

  return {
    logs,
    connectionState,
    lastJobEvent,
    clearLogs,
  };
}
