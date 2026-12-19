# AGENTS.md — Patokan Pengembangan Athena Scraper (`athena-scraper`)

## 1. Tujuan Proyek
**Athena Scraper** adalah aplikasi web lokal 100% gratis tanpa API key berbayar untuk scraping komentar/postingan (Play Store, Reddit, dan opsional Playwright lokal untuk Threads/X), lalu menganalisis *pain points* dan mengelompokkannya menjadi ide aplikasi menggunakan **automasi Gemini Web via Playwright (profil browser persisten)**.
- **Alur Analisis AI Utama:** Playwright (`launchPersistentContext`) membuka `gemini.google.com` memakai sesi login lokal (login sekali di Windows atau lewat TigerVNC di home server), mengirim batch prompt terstruktur, menunggu respons selesai, mengekstrak JSON, lalu memvalidasinya dengan `zod` ke SQLite.
- **Alur Fallback Manual:** Tombol *Copy Prompt* & *Paste/Import JSON* tetap tersedia di UI (memakai `promptBuilder.ts` & `importer.ts` yang sama) sebagai cadangan jika selector DOM Gemini Web berubah.
- **Lingkungan:** Windows (development & pemakaian sementara) → migrasi ke home server Linux (Docker Compose / native dengan dukungan login browser via TigerVNC).

## 2. Tech Stack Wajib (Jangan Diganti Tanpa Izin)
- **Struktur:** Monorepo TypeScript (`athena-scraper` dengan `apps/server` dan `apps/web`).
- **Backend:** Node.js + TypeScript + Express + `better-sqlite3` + Drizzle ORM + `zod` + Playwright.
- **Frontend:** React + Vite + Tailwind CSS + Lucide Icons dengan tema **Eye-Friendly Dark Neo-Brutalism**. Branding header: **Athena Scraper**.
- **Scraper:** `google-play-scraper`, native `fetch` (Reddit `.json`), Playwright (`launchPersistentContext` pada fase 5).
- **AI Engine:** Playwright Gemini Web Automator (TIDAK menggunakan Gemini API key / Google AI Studio).

## 3. Panduan Design System UI (Dark Neo-Brutalism — Eye-Friendly)
Semua komponen frontend di `apps/web` wajib mengikuti aturan ini (hindari putih murni `#FFFFFF` dan neon menyilaukan):
- **Permukaan & Latar:**
  - Kanvas utama: `#1C1C22` (Warm Charcoal)
  - Card & Panel: `#262630` (Elevated Graphite) + `ring-1 ring-inset ring-white/10`
  - Input form, textarea JSON, & kotak Live Logs: `#15151A` (Deep Slate) dengan fokus `#F4D35E` atau `#5ED3C6`
- **Tipografi:**
  - Font UI: `Space Grotesk` (atau `Plus Jakarta Sans`), font log/JSON: `JetBrains Mono`
  - Teks utama di atas gelap: `#F2EFE9` | Teks sekunder: `#A6A4B0`
  - Teks di atas tombol/badge aksen: `#141418` (bold, kontras tinggi)
- **Palet Aksen *Matte-Playful* (Solid, Tanpa Gradient):**
  - Primary / CTA Utama: Coral Lembut `#F07178`
  - Secondary / Aksi AI Gemini Web: Lavender Lembut `#B49BF7`
  - Success / Analyzed / Accent: Mint Teal `#5ED3C6`
  - Highlight / Active Tab / Pending: Butter Yellow `#F4D35E`
  - Soft Panel / Stat Badge: Dusty Pink `#F2B5C4`
- **Ciri Khas Neo-Brutalism & Interaksi:**
  - Border: `border-2 border-[#0B0B0F]`, `rounded-xl` (atau `rounded-full` untuk pill badge & toggle)
  - Hard shadow tanpa blur: `shadow-[4px_4px_0px_0px_#0B0B0F]` (card/panel), `shadow-[3px_3px_0px_0px_#0B0B0F]` (tombol/badge)
  - Efek klik taktil: `hover:-translate-x-[1px] hover:-translate-y-[1px] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition-all`
  - Komponen reusable wajib dibuat di `apps/web/src/components/ui/` (`NeoCard`, `NeoButton`, `NeoBadge`, `NeoTabs`, `NeoToggle`, `NeoProgress`).

## 4. Aturan Teknis & Guardrails
1. **Path Persisten:** Semua data persisten (SQLite `app.db`, profil browser Playwright `browser-profile/<platform>/`) WAJIB membaca env `DATA_DIR` (default `./data`) menggunakan `path.join` / `path.resolve`.
2. **Isolasi Profil Browser:** Profil Playwright wajib dipisah per platform: `DATA_DIR/browser-profile/gemini` untuk Gemini Web, dan `DATA_DIR/browser-profile/threads` atau `x` untuk medsos.
3. **Kompatibilitas Windows & TigerVNC Linux:**
   - Semua script `package.json` wajib berjalan mulus di Windows PowerShell.
   - Mode headless Playwright dapat diatur lewat env `PLAYWRIGHT_HEADLESS` (default `true` untuk automasi, dan selalu `false` untuk script `npm run login:*` agar bisa login langsung di Windows maupun lewat layar TigerVNC di home server).
4. **Concurrency & Resource Management:** Gunakan lock/antrean tunggal untuk semua job Playwright agar hanya maksimal 1 browser Chromium berjalan pada satu waktu (hemat RAM). Selalu tutup context browser di blok `finally`.
5. **Deduplikasi:** Tabel `raw_posts` wajib memiliki unique constraint pada `(source, external_id)` dengan `INSERT OR IGNORE` / `onConflictDoNothing()`.
6. **Privasi & Keamanan:** Jangan simpan PII sensitif; file `.env` dan folder `data/` wajib masuk `.gitignore`.
7. **Production Serving:** Saat `NODE_ENV=production`, Express di port `3001` menyajikan file statis dari `apps/web/dist`.

## 5. Skema Database Inti (SQLite)
- `scrape_jobs`: `id`, `source`, `query_or_target`, `status`, `items_found`, `created_at`, `finished_at`
- `raw_posts`: `id`, `job_id`, `source`, `external_id`, `url`, `content`, `rating_or_score`, `posted_at`, `is_analyzed`
- `pain_points`: `id`, `raw_post_id`, `problem_summary`, `category`, `urgency_score`, `willingness_to_pay_signal`
- `app_ideas`: `id`, `title`, `target_user`, `problem_statement`, `proposed_solution`, `evidence_count`, `avg_urgency`, `source_post_ids_json`, `status`

## 6. Checklist Fase Pengerjaan
- [x] **Fase 1:** Scaffolding monorepo `athena-scraper`, SQLite + Drizzle, `npm run dev` (Windows), endpoint dasar.
- [ ] **Fase 2:** Scraper Play Store & Reddit + async `jobRunner` + live logs (SSE).
- [ ] **Fase 3:** Gemini Web Playwright Automator (`launchPersistentContext` + CLI `login:gemini` + `promptBuilder` + `importer` `zod`) + fallback manual.
- [ ] **Fase 4:** Dashboard UI **Athena Scraper** bergaya Dark Neo-Brutalism (App Ideas + bukti kutipan, Scrape & Gemini Console, Raw Posts, Export MD).
- [ ] **Fase 5:** Scraper Playwright lokal (`launchPersistentContext` terpisah) untuk Threads/X.
- [ ] **Fase 6:** Scheduler `node-cron`, static serving production, `Dockerfile`, `docker-compose.yml`, `DEPLOY_HOMESERVER.md` (termasuk panduan login TigerVNC).

## 7. Protokol Selesai Tugas (Wajib untuk Agent)
Sebelum melaporkan satu fase selesai:
1. Jalankan typecheck (`tsc --noEmit`) dan pastikan build/dev server berjalan tanpa error di Windows.
2. Jalankan verifikasi/smoke test untuk fitur yang baru dibuat.
3. Centang fase terkait di Checklist dan catat ringkasan singkat di bagian "Catatan Progres".

## 8. Catatan Progres
- **Fase 1 (Selesai — 2026-12-19):**
  - Monorepo TypeScript `athena-scraper` (npm workspaces `apps/server` & `apps/web`) dengan `.gitignore`, `.env.example` (tanpa API key), `tsconfig.base.json`, dan script root `npm run dev` (`concurrently` menjalankan server port `3001` & web port `5173` sekaligus di Windows PowerShell).
  - Konfigurasi path persisten (`apps/server/src/config/env.ts` & `paths.ts`) membaca `DATA_DIR` (default `./data` terhadap root repo) dengan `path.resolve`/`path.join` dan auto-create direktori `data/` + `data/browser-profile/` (termasuk helper profil per platform `gemini`/`threads`/`x`).
  - Skema SQLite + Drizzle ORM (`apps/server/src/db/schema.ts` & `index.ts`) dengan init otomatis WAL + FK untuk 4 tabel (`scrape_jobs`, `raw_posts` dengan unique constraint `(source, external_id)`, `pain_points`, `app_ideas`).
  - Endpoint dasar (`apps/server/src/routes/api.ts`): `GET /api/health`, `GET /api/jobs`, `GET /api/ideas`, `PATCH /api/ideas/:id` (validasi `zod`), `GET /api/posts`, plus static serving production untuk `apps/web/dist`.
  - Halaman awal `apps/web` bertema Eye-Friendly Dark Neo-Brutalism (`#1C1C22`, judul **Athena Scraper**, cek koneksi live `/api/health` melalui proxy Vite).
  - Verifikasi lulus di Windows PowerShell: `npm run typecheck` (`tsc --noEmit`), `npm run build`, serta smoke test `npm run dev` (200 OK `/api/health` direct & via Vite proxy, semua endpoint dasar, `PATCH /api/ideas/:id`, dan deduplikasi `raw_posts`).