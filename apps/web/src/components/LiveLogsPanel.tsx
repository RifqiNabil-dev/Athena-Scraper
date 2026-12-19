import { useEffect, useRef, useState } from 'react';
import { Radio, Terminal, Trash2 } from 'lucide-react';
import { MAX_DISPLAY_LOGS, type DisplayLogItem, type SseConnectionState } from '../hooks/useLiveLogs';
import { NeoBadge, NeoButton, NeoCard, NeoToggle } from './ui';

export interface LiveLogsPanelProps {
  logs: DisplayLogItem[];
  connectionState: SseConnectionState;
  onClear: () => void;
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toTimeString().slice(0, 8);
}

function getSourceColorClass(source: string): string {
  const s = source.toLowerCase();
  if (s.includes('scheduler')) return 'text-[#F4D35E]';
  if (s.includes('gemini')) return 'text-[#B49BF7]';
  if (s.includes('playstore')) return 'text-[#5ED3C6]';
  if (s.includes('reddit')) return 'text-[#F07178]';
  if (s.includes('threads')) return 'text-[#B49BF7]';
  if (s === 'x' || s.includes('social-x')) return 'text-[#F2B5C4]';
  return 'text-[#F4D35E]';
}

function getLevelColorClass(level: DisplayLogItem['level']): string {
  if (level === 'error') return 'text-[#F07178]';
  if (level === 'warn') return 'text-[#F4D35E]';
  if (level === 'success') return 'text-[#5ED3C6]';
  return 'text-[#F2EFE9]';
}

export function LiveLogsPanel({
  logs,
  connectionState,
  onClear,
}: LiveLogsPanelProps) {
  const [autoScroll, setAutoScroll] = useState(true);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!autoScroll) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [logs, autoScroll]);

  const sseBadge = {
    connecting: { variant: 'yellow' as const, label: 'SSE Connecting...' },
    connected: { variant: 'mint' as const, label: 'SSE Connected' },
    reconnecting: { variant: 'coral' as const, label: 'SSE Reconnecting...' },
  }[connectionState];

  return (
    <NeoCard padding="md" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] text-[#5ED3C6]">
            <Terminal className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-base font-bold text-[#F2EFE9]">Live Logs</h2>
            <p className="font-mono text-[11px] text-[#A6A4B0]">GET /api/logs/stream (SSE)</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <NeoBadge
            variant={sseBadge.variant}
            size="xs"
            elevated={false}
            icon={<Radio className="h-3 w-3" strokeWidth={2.5} />}
          >
            {sseBadge.label}
          </NeoBadge>

          <NeoToggle
            checked={autoScroll}
            onChange={setAutoScroll}
            label="Auto-scroll"
            accent="mint"
          />

          <NeoButton
            variant="surface"
            size="sm"
            onClick={onClear}
            leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={2.5} />}
          >
            Clear
          </NeoButton>
        </div>
      </div>

      <div
        ref={scrollContainerRef}
        role="log"
        aria-live="polite"
        aria-label="Console Live Logs SSE"
        data-testid="live-logs-console"
        className="h-[520px] max-h-[520px] lg:h-[680px] lg:max-h-[680px] overflow-y-auto overscroll-contain rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 font-mono text-xs leading-relaxed text-[#F2EFE9]"
      >
        {logs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-[#A6A4B0]">
            <Terminal className="h-6 w-6 text-[#5ED3C6]" aria-hidden="true" />
            <p>Menunggu event log dari scraper atau Gemini Web Playwright...</p>
            <p className="text-[11px]">
              Jalankan scraper atau AI Analyzer di panel kiri untuk memantau progres secara real-time.
            </p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {logs.map((entry) => (
              <div
                key={entry.key}
                className={`flex flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words rounded px-1.5 py-0.5 ${
                  entry.kind === 'status'
                    ? 'border border-[#0B0B0F] bg-[#262630]'
                    : ''
                }`}
              >
                <span className="shrink-0 text-[#A6A4B0]">
                  [{formatLogTime(entry.timestamp)}]
                </span>
                <span className={`shrink-0 font-bold ${getSourceColorClass(entry.source)}`}>
                  [{entry.jobId !== null ? `job#${entry.jobId}:` : 'sys:'}
                  {entry.source}]
                </span>
                <span className={getLevelColorClass(entry.level)}>{entry.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[#A6A4B0]">
        <span>Buffer ring otomatis (maks {MAX_DISPLAY_LOGS} event terbaru)</span>
        <span
          data-testid="live-logs-line-count"
          className="rounded-lg border-2 border-[#0B0B0F] bg-[#15151A] px-2.5 py-0.5 font-bold text-[#F2EFE9]"
        >
          {logs.length} / {MAX_DISPLAY_LOGS} baris
        </span>
      </div>
    </NeoCard>
  );
}
