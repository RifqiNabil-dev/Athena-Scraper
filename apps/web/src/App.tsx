import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Database,
  Lightbulb,
  Radar,
  RefreshCw,
  ServerCrash,
  Sparkles,
} from 'lucide-react';

interface HealthPayload {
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

type ConnectionState = 'checking' | 'connected' | 'error';

export default function App() {
  const [state, setState] = useState<ConnectionState>('checking');
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const checkHealth = useCallback(async () => {
    setState('checking');
    setErrorMessage(null);

    try {
      const response = await fetch('/api/health');
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const data = (await response.json()) as HealthPayload;
      setHealth(data);
      setState('connected');
    } catch (error) {
      setHealth(null);
      setState('error');
      setErrorMessage(error instanceof Error ? error.message : 'Gagal terhubung ke server');
    }
  }, []);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  const statusBadge = {
    checking: {
      bg: 'bg-[#F4D35E]',
      label: 'Memeriksa /api/health...',
      icon: Activity,
    },
    connected: {
      bg: 'bg-[#5ED3C6]',
      label: 'Backend Connected (200 OK)',
      icon: CheckCircle2,
    },
    error: {
      bg: 'bg-[#F07178]',
      label: 'Backend Offline',
      icon: ServerCrash,
    },
  }[state];

  const StatusIcon = statusBadge.icon;

  return (
    <div className="min-h-screen bg-[#1C1C22] text-[#F2EFE9] px-4 py-10 sm:px-8">
      <div className="mx-auto max-w-4xl space-y-6">
        <header className="flex flex-col gap-4 rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-6 shadow-[4px_4px_0px_0px_#0B0B0F] ring-1 ring-inset ring-white/10 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 border-[#0B0B0F] bg-[#B49BF7] text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F]">
              <Radar className="h-6 w-6" strokeWidth={2.5} />
            </div>
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-[#F2EFE9] sm:text-3xl">
                Athena Scraper
              </h1>
              <p className="mt-1 text-sm text-[#A6A4B0]">
                Local zero-API-key pain-point discovery &amp; Gemini Web Playwright analyzer
              </p>
            </div>
          </div>

          <div
            role="status"
            aria-live="polite"
            className={`inline-flex items-center gap-2 self-start rounded-full border-2 border-[#0B0B0F] px-3.5 py-1.5 text-xs font-bold text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F] sm:self-auto ${statusBadge.bg}`}
          >
            <StatusIcon className="h-4 w-4 shrink-0" strokeWidth={2.5} />
            <span>{statusBadge.label}</span>
          </div>
        </header>

        <main className="space-y-6">
          <section className="rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-6 shadow-[4px_4px_0px_0px_#0B0B0F] ring-1 ring-inset ring-white/10">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2.5">
                <Database className="h-5 w-5 text-[#5ED3C6]" />
                <h2 className="text-lg font-bold text-[#F2EFE9]">Status Koneksi &amp; SQLite</h2>
              </div>

              <button
                type="button"
                onClick={() => void checkHealth()}
                disabled={state === 'checking'}
                className="inline-flex items-center justify-center gap-2 rounded-xl border-2 border-[#0B0B0F] bg-[#F07178] px-4 py-2 text-sm font-bold text-[#141418] shadow-[3px_3px_0px_0px_#0B0B0F] transition-all hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none disabled:cursor-not-allowed disabled:opacity-70"
              >
                <RefreshCw
                  className={`h-4 w-4 ${state === 'checking' ? 'animate-spin' : ''}`}
                  strokeWidth={2.5}
                />
                <span>Cek Ulang Koneksi</span>
              </button>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <StatTile
                label="Scrape Jobs"
                value={health?.counts.jobs ?? 0}
                accentClass="bg-[#F4D35E]"
              />
              <StatTile
                label="Raw Posts"
                value={health?.counts.posts ?? 0}
                accentClass="bg-[#5ED3C6]"
              />
              <StatTile
                label="Pain Points"
                value={health?.counts.pain_points ?? 0}
                accentClass="bg-[#F2B5C4]"
              />
              <StatTile
                label="App Ideas"
                value={health?.counts.ideas ?? 0}
                accentClass="bg-[#B49BF7]"
              />
            </div>

            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between text-xs text-[#A6A4B0]">
                <span className="font-mono">GET /api/health</span>
                <span>{health ? `Env: ${health.env}` : 'Menunggu respons'}</span>
              </div>

              <pre className="overflow-x-auto rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-4 font-mono text-xs leading-relaxed text-[#F2EFE9]">
                {state === 'error'
                  ? JSON.stringify({ status: 'error', message: errorMessage }, null, 2)
                  : health
                    ? JSON.stringify(health, null, 2)
                    : '// Menghubungi /api/health ...'}
              </pre>
            </div>
          </section>

          <section className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-5 shadow-[4px_4px_0px_0px_#0B0B0F] ring-1 ring-inset ring-white/10">
              <div className="flex items-center gap-2 text-sm font-bold text-[#F2EFE9]">
                <Sparkles className="h-4 w-4 text-[#B49BF7]" />
                <span>Fase 1 Siap</span>
              </div>
              <p className="mt-2 text-sm text-[#A6A4B0]">
                Monorepo TypeScript, SQLite + Drizzle ORM (4 tabel inti), dan endpoint dasar sudah
                aktif tanpa API key berbayar.
              </p>
            </div>

            <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#262630] p-5 shadow-[4px_4px_0px_0px_#0B0B0F] ring-1 ring-inset ring-white/10">
              <div className="flex items-center gap-2 text-sm font-bold text-[#F2EFE9]">
                <Lightbulb className="h-4 w-4 text-[#F4D35E]" />
                <span>Tahap Berikutnya</span>
              </div>
              <p className="mt-2 text-sm text-[#A6A4B0]">
                Fase 2 akan menambahkan scraper Play Store &amp; Reddit beserta async job runner dan
                live logs berbasis SSE.
              </p>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

function StatTile({
  label,
  value,
  accentClass,
}: {
  label: string;
  value: number;
  accentClass: string;
}) {
  return (
    <div className="rounded-xl border-2 border-[#0B0B0F] bg-[#15151A] p-3.5">
      <span
        className={`inline-block rounded-full border-2 border-[#0B0B0F] px-2.5 py-0.5 text-[11px] font-bold text-[#141418] ${accentClass}`}
      >
        {label}
      </span>
      <div className="mt-2 font-mono text-2xl font-bold text-[#F2EFE9]">{value}</div>
    </div>
  );
}
