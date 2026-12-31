import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';

// Isolate smoke test database & browser profiles BEFORE loading env/db/app modules.
process.env.DATA_DIR = './data/smoke-phase5';
process.env.NODE_ENV = 'production';

interface SseEventPayload {
  type?: string;
  jobId?: number | null;
  source?: string;
  status?: string;
  level?: string;
  message?: string;
  items_found?: number;
  inserted_count?: number;
  duplicate_count?: number;
  stopped_early?: boolean;
  error?: string;
  meta?: Record<string, unknown>;
}

async function waitForJobViaSse(
  baseUrl: string,
  jobId: number,
  timeoutMs = 60_000
): Promise<{ logs: SseEventPayload[]; terminalStatus: SseEventPayload }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/api/jobs/${jobId}/logs`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });

    assert.equal(res.status, 200, `Expected 200 on /api/jobs/${jobId}/logs, got ${res.status}`);
    assert.ok(res.body, 'SSE response body is missing');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const logs: SseEventPayload[] = [];
    let terminalStatus: SseEventPayload | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        const dataLines = chunk
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());

        if (dataLines.length === 0) continue;
        const parsed = JSON.parse(dataLines.join('\n')) as SseEventPayload;

        if (parsed.type === 'log') {
          logs.push(parsed);
        } else if (parsed.type === 'status') {
          if (parsed.status === 'completed' || parsed.status === 'failed') {
            terminalStatus = parsed;
          }
        }
      }
    }

    assert.ok(terminalStatus, `Job #${jobId} SSE stream ended without terminal status`);
    return { logs, terminalStatus };
  } finally {
    clearTimeout(timer);
  }
}

function runNpmLoginSocial(
  repoRoot: string,
  args: string[],
  extraEnv?: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const child = spawn(npmCmd, ['run', 'login:social', '--', ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATA_DIR: './data/smoke-phase5',
        ...(extraEnv ?? {}),
      },
      shell: process.platform === 'win32',
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`npm run login:social timed out after 30s (args=${args.join(' ')})`));
    }, 30_000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function run(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const smokeDir = path.join(repoRoot, 'data', 'smoke-phase5');
  const webDistIndex = path.join(repoRoot, 'apps', 'web', 'dist', 'index.html');

  assert.ok(
    fs.existsSync(webDistIndex),
    `Expected built frontend at ${webDistIndex}. Run "npm run build" first.`
  );

  fs.rmSync(smokeDir, { recursive: true, force: true });

  const { createApp } = await import('../app.js');
  const { db, rawPosts, sqlite } = await import('../db/index.js');
  const { isBrowserBusy } = await import('../services/browserLock.js');
  const { resolveBrowserProfilePath } = await import('../config/paths.js');
  const { scrapeRedditViaRss } = await import('../scrapers/reddit.js');
  const { getPlatformSearchUrl } = await import('../scrapers/playwrightSocial.js');
  const { launchStealthPersistentContext } = await import('../utils/playwrightLaunch.js');

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke:phase5] Server listening on ${baseUrl}`);

  // Local mock server for Threads & X (login, unauth redirect, GraphQL network interception, DOM fallback)
  let threadsAuthMode: 'unauthenticated' | 'authenticated' = 'unauthenticated';
  let xTransientReloadHits = 0;
  let lastXSearchReqUrl = '';
  const mockSocialServer = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';

    // Login pages for login:social CLI test
    if (reqUrl.startsWith('/threads-login') || reqUrl.startsWith('/login')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Threads Login</h1><form action="/login"><input name="username"/></form></body></html>');
      return;
    }
    if (reqUrl.startsWith('/x-login') || reqUrl.startsWith('/i/flow/login')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>X Login</h1><button data-testid="loginButton">Log in</button></body></html>');
      return;
    }

    // Threads GraphQL mock endpoint (35 items page 1 + 30 items page 2 = 65 total)
    if (reqUrl.startsWith('/threads/api/graphql')) {
      const parsed = new URL(reqUrl, 'http://127.0.0.1');
      const pageNum = Number(parsed.searchParams.get('page') || '1');
      const start = pageNum === 1 ? 1 : 36;
      const count = pageNum === 1 ? 35 : 30;
      const items = [];
      for (let i = start; i < start + count; i += 1) {
        items.push({
          pk: `3526000000${i}`,
          code: `THCODE${String(i).padStart(3, '0')}`,
          user: { username: `umkm_user_${i}` },
          caption: {
            text: `Keluhan Threads #${i}: Aplikasi kasir warung susah dipakai saat sinyal mati, butuh mode offline ringan.`,
          },
          like_count: 10 + i,
          taken_at: 1734595200 + i * 60,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      // Include Meta's anti-hijack prefix to test stripping!
      res.end(`for (;;);${JSON.stringify({ data: { search_results: { edges: items.map((node) => ({ node })) } } })}`);
      return;
    }

    // Threads search page
    if (reqUrl.startsWith('/threads/search')) {
      if (threadsAuthMode === 'unauthenticated') {
        res.writeHead(302, { Location: '/login?next=search' });
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <body style="min-height: 4000px" data-social-authenticated="true">
    <main data-testid="search-results">
      <h1>Threads Search</h1>
      <div id="feed"></div>
    </main>
    <script>
      let pageLoaded = 0;
      async function loadPage(p) {
        if (pageLoaded >= p) return;
        pageLoaded = p;
        await fetch('/threads/api/graphql?page=' + p);
        const div = document.createElement('div');
        div.textContent = 'Loaded batch ' + p;
        document.getElementById('feed').appendChild(div);
      }
      loadPage(1);
      window.addEventListener('scroll', () => {
        if (window.scrollY > 150) {
          loadPage(2);
        }
      });
    </script>
  </body>
</html>`);
      return;
    }

    // X empty GraphQL JSON response (tests Round 0 network=0 + matchedJsonResponsesCount > 0 diagnostic)
    if (reqUrl.startsWith('/x/api/graphql/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [] } } } } }));
      return;
    }

    // X search page (DOM Fallback WITHOUT data-testid="tweet", role="article", or data-testid="tweetText")
    if (reqUrl.startsWith('/x/search')) {
      lastXSearchReqUrl = reqUrl;
      if (reqUrl.includes('transient_x_reload')) {
        xTransientReloadHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (xTransientReloadHits === 1) {
          res.end(`<!doctype html>
<html>
  <head><title>X Transient Error</title></head>
  <body data-social-authenticated="true">
    <nav><button data-testid="SideNav_AccountSwitcher_Button">Account</button></nav>
    <main data-testid="primaryColumn">
      <div>Something went wrong. Try reloading.</div>
    </main>
  </body>
</html>`);
          return;
        }
        res.end(`<!doctype html>
<html>
  <head><title>X Search Results</title></head>
  <body data-social-authenticated="true">
    <nav><button data-testid="SideNav_AccountSwitcher_Button">Account</button></nav>
    <main data-testid="primaryColumn">
      <article>
        <div>
          <a href="/x_reload_ok"><span lang="id">@x_reload_ok</span></a>
          <a href="/x_reload_ok/status/199900000000000001"><time datetime="2026-12-20T01:00:00.000Z">1m</time></a>
        </div>
        <div lang="id">Keluhan X Setelah Reload: Aplikasi invoice UMKM belum mendukung export PDF offline.</div>
      </article>
    </main>
  </body>
</html>`);
        return;
      }

      if (reqUrl.includes('gali_next_x')) {
        const wave0Html = Array.from({ length: 8 }, (_, idx) => {
          const n = idx + 1;
          return `<article>
            <div>
              <a href="/x_dig_${n}"><span lang="id">@x_dig_${n}</span></a>
              <a href="/x_dig_${n}/status/1900000000000000${String(n).padStart(2, '0')}"><time datetime="2026-12-18T01:00:00.000Z">1d</time></a>
            </div>
            <div lang="id">Keluhan X Lama #${n}: Sudah pernah disimpan di SQLite sebelumnya.</div>
          </article>`;
        }).join('\n');

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <body style="min-height: 6000px" data-social-authenticated="true">
    <nav><button data-testid="SideNav_AccountSwitcher_Button">Account</button></nav>
    <main data-testid="primaryColumn" id="x-dig-feed">${wave0Html}</main>
    <script>
      let wave = 0;
      const feed = document.getElementById('x-dig-feed');
      window.addEventListener('scroll', () => {
        if (window.scrollY < 200) return;
        if (wave === 0) {
          wave = 1;
          for (let n = 9; n <= 15; n += 1) {
            const art = document.createElement('article');
            const id = '1900000000000000' + String(n).padStart(2, '0');
            art.innerHTML = '<div><a href="/x_dig_' + n + '"><span lang="id">@x_dig_' + n + '</span></a><a href="/x_dig_' + n + '/status/' + id + '"><time datetime="2026-12-18T02:00:00.000Z">1d</time></a></div><div lang="id">Keluhan X Lama #' + n + ': Masih duplikat di ronde scroll 1.</div>';
            feed.appendChild(art);
          }
        } else if (wave === 1 && window.scrollY > 1200) {
          wave = 2;
          for (let n = 16; n <= 19; n += 1) {
            const art = document.createElement('article');
            const id = '1900000000000000' + String(n).padStart(2, '0');
            art.innerHTML = '<div><a href="/x_dig_' + n + '"><span lang="id">@x_dig_' + n + '</span></a><a href="/x_dig_' + n + '/status/' + id + '"><time datetime="2026-12-19T03:00:00.000Z">1h</time></a></div><div lang="id">Keluhan X Baru #' + n + ': Ditemukan setelah melewati 15 post lama!</div>';
            feed.appendChild(art);
          }
        }
      });
    </script>
  </body>
</html>`);
        return;
      }

      const tweetsHtml = [
        // #1: Tier 2 (div[lang]) with author handle in span[lang] inside profile link
        `<article>
          <div>
            <a href="/founder_id_1"><span lang="id">@founder_id_1</span></a>
            <a href="/founder_id_1/status/186910000000000001"><time datetime="2026-12-19T01:00:00.000Z">1h</time></a>
          </div>
          <div lang="id">Keluhan X #1: Susah banget cari aplikasi pembukuan kasir UMKM yang bisa jalan 100% offline tanpa langganan mahal.</div>
          <button data-testid="like" aria-label="7 Likes">7</button>
        </article>`,
        // #2: Tier 2 (span[lang]) without data-testid="tweetText"
        `<article>
          <div>
            <a href="/founder_id_2"><span>Founder 2</span></a>
            <a href="/founder_id_2/status/186910000000000002"><time datetime="2026-12-19T02:00:00.000Z">2h</time></a>
          </div>
          <div><span lang="id">Keluhan X #2: Aplikasi stok barang di HP sering crash waktu scan barcode saat koneksi lambat.</span></div>
          <button data-testid="like" aria-label="14 Likes">14</button>
        </article>`,
        // #3: Tier 3 ([dir="auto"] outside compact author header, time, and [role="group"])
        `<article>
          <div>
            <div dir="auto">Founder Tiga</div>
            <div dir="auto">@founder_id_3</div>
            <span>·</span>
            <a href="/founder_id_3/status/186910000000000003"><time datetime="2026-12-19T03:00:00.000Z">3h</time></a>
          </div>
          <div dir="auto">Keluhan X #3: Butuh aplikasi pengingat jatuh tempo tagihan klien untuk freelancer tanpa biaya bulanan.</div>
          <div role="group"><div dir="auto">21</div><div dir="auto">1.2K</div></div>
        </article>`,
        // #4: Tier 4 (article.innerText line cleanup: no data-testid, no [lang], no [dir="auto"])
        `<article>
          <div>
            <div>Founder Empat</div>
            <div>@founder_id_4</div>
            <div>·</div>
            <a href="/founder_id_4/status/186910000000000004"><time datetime="2026-12-19T04:00:00.000Z">4h</time></a>
          </div>
          <p>Keluhan X #4: Catatan hutang piutang pelanggan warung masih manual di buku tulis dan sering hilang.</p>
          <div>28</div>
        </article>`,
        // #5: Tier 3 ([dir="auto"] with analytics sub-link)
        `<article>
          <div data-testid="User-Name"><div dir="auto">Founder Lima</div><div dir="auto">@founder_id_5</div></div>
          <a href="/founder_id_5/status/186910000000000005"><time datetime="2026-12-19T05:00:00.000Z">5h</time></a>
          <div dir="auto">Keluhan X #5: Susah rekap jadwal shift karyawan kedai kopi kecil dari HP.</div>
          <a href="/founder_id_5/status/186910000000000005/analytics"><span dir="auto">350</span></a>
        </article>`,
        // Non-tweet article without /status/ link (must be ignored)
        `<article><h2>Trends for you</h2><div dir="auto">Topik hangat hari ini</div></article>`,
        // Promoted Ad article (must be ignored)
        `<article>
          <span>Ad</span>
          <a href="/promo_brand/status/999999999999"><time datetime="2026-12-19T06:00:00.000Z">1h</time></a>
          <div dir="auto">Promo diskon besar besaran klik di sini!</div>
        </article>`,
      ].join('\n');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <body data-social-authenticated="true">
    <nav><button data-testid="SideNav_AccountSwitcher_Button">Account</button></nav>
    <main data-testid="primaryColumn">${tweetsHtml}</main>
    <script>
      fetch('/x/api/graphql/abc123/SearchTimelineEmpty?variables=%7B%7D').catch(() => {});
    </script>
  </body>
</html>`);
      return;
    }

    // Reddit RSS mock: combined /r/a+b+c+d/search.rss returns 404, single-sub /r/<a>/search.rss returns Atom XML
    if (reqUrl.startsWith('/reddit-rss/r/')) {
      const m = reqUrl.match(/^\/reddit-rss\/r\/([^/]+)\/search\.rss/i);
      const targetSub = m?.[1] ?? '';
      if (targetSub.includes('+')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/atom+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_rss${targetSub}1</id>
    <title>Keluhan RSS di r/${targetSub}</title>
    <link href="https://www.reddit.com/r/${targetSub}/comments/rss${targetSub}1/keluhan/" />
    <published>2026-12-19T08:00:00+00:00</published>
    <category term="${targetSub}" />
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;p&gt;Butuh aplikasi ringan untuk ${targetSub}.&lt;/p&gt;&lt;!-- SC_ON --&gt;</content>
  </entry>
</feed>`);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => {
    mockSocialServer.listen(0, '127.0.0.1', () => resolve());
  });
  const mockAddr = mockSocialServer.address() as AddressInfo;
  const mockBase = `http://127.0.0.1:${mockAddr.port}`;

  process.env.THREADS_BASE_URL = `${mockBase}/threads`;
  process.env.X_BASE_URL = `${mockBase}/x`;

  try {
    // 0a. Unit verification of getPlatformSearchUrl (Threads recent vs top, X latest vs top, X since: timeFilter)
    {
      const thDefaultUrl = getPlatformSearchUrl('threads', 'kasir offline');
      const thRecentUrl = getPlatformSearchUrl('threads', 'kasir offline', { sort: 'recent' });
      const thTopUrl = getPlatformSearchUrl('threads', 'kasir offline', { sort: 'top' });

      assert.equal(thDefaultUrl, thRecentUrl, 'Threads default sort must match recent');
      assert.ok(
        thRecentUrl.includes('serp_type=default') && thRecentUrl.includes('&filter=recent'),
        `Threads recent URL must include filter=recent, got: ${thRecentUrl}`
      );
      assert.ok(
        thTopUrl.includes('serp_type=default') && !thTopUrl.includes('filter=recent'),
        `Threads top URL must omit filter=recent, got: ${thTopUrl}`
      );

      const xDefaultUrl = getPlatformSearchUrl('x', 'kasir umkm');
      const xLatestUrl = getPlatformSearchUrl('x', 'kasir umkm', {
        sort: 'latest',
        timeFilter: 'all',
      });
      assert.equal(xDefaultUrl, xLatestUrl, 'X default sort must match latest + all');
      assert.ok(
        xLatestUrl.includes('src=typed_query') && xLatestUrl.includes('&f=live'),
        `X latest URL must include f=live, got: ${xLatestUrl}`
      );
      assert.equal(
        new URL(xLatestUrl).searchParams.get('q'),
        'kasir umkm',
        'X timeFilter=all must not append since:'
      );

      const fixedNow = new Date(2026, 11, 20, 12, 0, 0); // 2026-12-20 local
      const xTopMonthFixed = getPlatformSearchUrl('x', 'kasir umkm', {
        sort: 'top',
        timeFilter: 'month',
        now: fixedNow,
      });
      assert.ok(
        xTopMonthFixed.includes('src=typed_query') && !xTopMonthFixed.includes('f=live'),
        `X top URL must omit f=live, got: ${xTopMonthFixed}`
      );
      assert.equal(
        new URL(xTopMonthFixed).searchParams.get('q'),
        'kasir umkm since:2026-11-20',
        `X timeFilter=month (-30d from 2026-12-20) must append since:2026-11-20, got: ${xTopMonthFixed}`
      );

      const xMonthLive = getPlatformSearchUrl('x', 'kasir umkm', {
        sort: 'top',
        timeFilter: 'month',
      });
      assert.match(
        new URL(xMonthLive).searchParams.get('q') ?? '',
        /^kasir umkm since:\d{4}-\d{2}-\d{2}$/,
        `X timeFilter=month live clock must append since:YYYY-MM-DD, got: ${xMonthLive}`
      );

      const xExistingSince = getPlatformSearchUrl('x', 'kasir umkm since:2026-01-15', {
        sort: 'top',
        timeFilter: 'month',
        now: fixedNow,
      });
      assert.equal(
        new URL(xExistingSince).searchParams.get('q'),
        'kasir umkm since:2026-01-15',
        'X timeFilter must NOT duplicate since: when keyword already has since:'
      );

      const xExistingUntil = getPlatformSearchUrl('x', 'kasir umkm UNTIL:2026-12-01', {
        sort: 'latest',
        timeFilter: 'week',
        now: fixedNow,
      });
      assert.equal(
        new URL(xExistingUntil).searchParams.get('q'),
        'kasir umkm UNTIL:2026-12-01',
        'X timeFilter must NOT append since: when keyword already has until: (case-insensitive)'
      );

      console.log(
        '[smoke:phase5] PASS: getPlatformSearchUrl verified (Threads recent/top, X latest/top, X since: timeFilter & no duplicate operator)'
      );
    }

    // 0. Verify launchStealthPersistentContext(..., { headless: true }) anti-headless fingerprint
    {
      const stealthProfileDir = path.join(smokeDir, 'tmp-stealth-verify');
      let stealthCtx = null as Awaited<ReturnType<typeof launchStealthPersistentContext>> | null;
      try {
        stealthCtx = await launchStealthPersistentContext(stealthProfileDir, {
          headless: true,
        });
        const stealthPage = stealthCtx.pages()[0] ?? (await stealthCtx.newPage());
        await stealthPage.goto(`${mockBase}/x-login`, { waitUntil: 'domcontentloaded' });
        const fp = await stealthPage.evaluate(() => ({
          webdriver: navigator.webdriver,
          isWebdriverUndefined: navigator.webdriver === undefined,
          userAgent: navigator.userAgent,
          languages: Array.from(navigator.languages || []),
        }));
        assert.equal(
          fp.isWebdriverUndefined,
          true,
          `Expected navigator.webdriver === undefined in headless stealth context, got ${String(fp.webdriver)}`
        );
        assert.equal(
          fp.userAgent.includes('HeadlessChrome'),
          false,
          `Expected headless User-Agent without HeadlessChrome, got "${fp.userAgent}"`
        );
        assert.ok(
          /Chrome\/\d+\./.test(fp.userAgent),
          `Expected standard desktop Chrome User-Agent, got "${fp.userAgent}"`
        );
        assert.deepEqual(
          fp.languages,
          ['id-ID', 'id', 'en-US', 'en'],
          `Expected normalized navigator.languages, got ${JSON.stringify(fp.languages)}`
        );
        console.log(
          `[smoke:phase5] PASS: launchStealthPersistentContext (headless=true) verified (webdriver=undefined, UA="${fp.userAgent}")`
        );
      } finally {
        if (stealthCtx) {
          await stealthCtx.close();
        }
        fs.rmSync(stealthProfileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }

    // 1. Check GET /api/social/status initially (no profiles created)
    {
      const res = await fetch(`${baseUrl}/api/social/status`);
      assert.equal(res.status, 200, 'Expected 200 on GET /api/social/status');
      const body = (await res.json()) as {
        maxItemsCap: number;
        profiles: {
          threads: { path: string };
          x: { path: string };
          reddit: { exists: boolean; initialized: boolean; path: string };
        };
        threads: { exists: boolean; initialized: boolean; path: string };
        x: { exists: boolean; initialized: boolean; path: string };
        reddit: { exists: boolean; initialized: boolean; path: string };
        browserLock: { locked: boolean };
      };
      assert.equal(body.maxItemsCap, 50, 'Expected maxItemsCap=50');
      assert.equal(body.threads.exists, false, 'Expected threads.exists=false initially');
      assert.equal(body.threads.initialized, false, 'Expected threads.initialized=false initially');
      assert.equal(body.threads.path, 'browser-profile/threads', 'Expected safe relative threads profile path');
      assert.equal(body.profiles.threads.path, 'browser-profile/threads');
      assert.equal(body.x.exists, false, 'Expected x.exists=false initially');
      assert.equal(body.x.initialized, false, 'Expected x.initialized=false initially');
      assert.equal(body.x.path, 'browser-profile/x', 'Expected safe relative x profile path');
      assert.equal(body.profiles.x.path, 'browser-profile/x');
      assert.equal(body.reddit.exists, false, 'Expected reddit.exists=false initially');
      assert.equal(body.reddit.initialized, false, 'Expected reddit.initialized=false initially');
      assert.equal(body.reddit.path, 'browser-profile/reddit', 'Expected safe relative reddit profile path');
      assert.equal(body.profiles.reddit.path, 'browser-profile/reddit');
      assert.equal(body.browserLock.locked, false, 'Expected browserLock.locked=false');
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('threads')),
        false,
        'GET /api/social/status must not create threads profile folder'
      );
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('x')),
        false,
        'GET /api/social/status must not create x profile folder'
      );
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('reddit')),
        false,
        'GET /api/social/status must not create reddit profile folder'
      );
      console.log('[smoke:phase5] PASS: GET /api/social/status initial state & non-mutating check verified');
    }

    // 2. Pre-login guard via POST /api/jobs/run (threads)
    {
      const runRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 20,
          headless: true,
        }),
      });
      assert.equal(runRes.status, 202, 'Expected 202 on POST /api/jobs/run for threads');
      const runJson = (await runRes.json()) as { jobId: number };
      const sse = await waitForJobViaSse(baseUrl, runJson.jobId, 20_000);
      assert.equal(sse.terminalStatus.status, 'failed', 'Pre-login threads job must fail');
      const errorText =
        sse.terminalStatus.error ??
        sse.logs
          .filter((l) => l.level === 'error')
          .map((l) => l.message ?? '')
          .join(' | ');
      assert.ok(
        errorText.includes('npm run login:social -- --platform=threads'),
        `Expected friendly login:social error, got: ${errorText}`
      );
      assert.equal(isBrowserBusy(), false, 'browserLock must be released');
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('threads')),
        false,
        'Failed pre-login run must NOT create an empty threads profile folder'
      );
      console.log('[smoke:phase5] PASS: Pre-login guard fails cleanly with login:social instruction');
    }

    // 3. CLI npm run login:social (--help + --platform=threads with auto-close)
    {
      const helpOut = await runNpmLoginSocial(repoRoot, ['--help']);
      assert.equal(helpOut.status, 0, `login:social --help failed: ${helpOut.stderr}`);
      assert.ok(
        helpOut.stdout.includes('--platform=threads') && helpOut.stdout.includes('--platform=x'),
        'Expected --help output to mention both threads and x'
      );

      const loginThreads = await runNpmLoginSocial(
        repoRoot,
        ['--platform=threads', '--auto-close-ms=1500'],
        { THREADS_LOGIN_URL: `${mockBase}/threads-login` }
      );
      assert.equal(
        loginThreads.status,
        0,
        `login:social --platform=threads failed (code=${loginThreads.status}): ${loginThreads.stderr}`
      );

      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('threads')),
        true,
        'Expected threads profile directory to be created by login:social'
      );
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('x')),
        false,
        'Expected x profile directory to stay isolated & untouched'
      );
      assert.equal(
        fs.existsSync(resolveBrowserProfilePath('gemini')),
        false,
        'Expected gemini profile directory to stay isolated & untouched'
      );

      const statusRes = await (await fetch(`${baseUrl}/api/social/status`)).json() as {
        threads: { exists: boolean; initialized: boolean };
        x: { exists: boolean; initialized: boolean };
      };
      assert.equal(statusRes.threads.initialized, true, 'Expected threads.initialized=true after login:social');
      assert.equal(statusRes.x.exists, false, 'Expected x.exists=false after threads login');
      console.log('[smoke:phase5] PASS: npm run login:social (--help & --platform=threads) & profile isolation verified');
    }

    // 4. In-browser unauthenticated redirect detection (even when profile folder exists)
    {
      threadsAuthMode = 'unauthenticated';
      const runRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 20,
          headless: true,
        }),
      });
      assert.equal(runRes.status, 202);
      const runJson = (await runRes.json()) as { jobId: number };
      const sse = await waitForJobViaSse(baseUrl, runJson.jobId, 30_000);
      assert.equal(sse.terminalStatus.status, 'failed');
      const redirectErrText =
        sse.terminalStatus.error ??
        sse.logs
          .filter((l) => l.level === 'error')
          .map((l) => l.message ?? '')
          .join(' | ');
      assert.ok(
        redirectErrText.includes('npm run login:social -- --platform=threads'),
        `Expected friendly login error on redirect, got: ${redirectErrText}`
      );
      assert.equal(isBrowserBusy(), false, 'browserLock must be released after unauth redirect');
      console.log('[smoke:phase5] PASS: In-browser unauthenticated redirect detected & browser closed');
    }

    // 5. Threads Network Interception + Hard-Cap 50 + Random 2-5s Scroll Delay + Dedupe
    {
      threadsAuthMode = 'authenticated';
      const runRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 80, // Exceeds 50 -> must be hard-capped to 50!
          headless: true,
        }),
      });
      assert.equal(runRes.status, 202);
      const runJson = (await runRes.json()) as { jobId: number };
      const sse = await waitForJobViaSse(baseUrl, runJson.jobId, 45_000);
      assert.equal(
        sse.terminalStatus.status,
        'completed',
        `Expected Threads scrape to complete, got error: ${sse.terminalStatus.error}`
      );
      assert.equal(
        sse.terminalStatus.items_found,
        50,
        `Expected hard-cap of 50 items (from 65 available), got ${sse.terminalStatus.items_found}`
      );
      assert.equal(sse.terminalStatus.inserted_count, 50, 'Expected 50 new threads rows inserted');

      const scrollLog = sse.logs.find(
        (entry) => typeof entry.meta?.delayMs === 'number'
      );
      assert.ok(scrollLog, 'Expected scroll log entry with random delayMs metadata');
      const delayMs = Number(scrollLog.meta?.delayMs);
      assert.ok(
        delayMs >= 2000 && delayMs <= 5000,
        `Expected random scroll delay in [2000, 5000]ms, got ${delayMs}ms`
      );
      assert.equal(isBrowserBusy(), false, 'browserLock must be released after Threads run');

      // Re-run #2 with skipExisting=true & earlyStopOnDuplicates=true: top 35 are in SQLite -> early stop on Round 0 with 0 scrolls!
      const run2Res = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 20,
          headless: true,
          skipExisting: true,
          earlyStopOnDuplicates: true,
        }),
      });
      const run2Json = (await run2Res.json()) as { jobId: number };
      const sse2 = await waitForJobViaSse(baseUrl, run2Json.jobId, 30_000);
      assert.equal(sse2.terminalStatus.status, 'completed');
      assert.equal(sse2.terminalStatus.items_found, 0, 'Expected 0 new posts when early stop triggers on Round 0');
      assert.equal(sse2.terminalStatus.inserted_count, 0, 'Expected 0 new rows on duplicate re-run');
      assert.equal(sse2.terminalStatus.duplicate_count, 12, 'Expected 12 consecutive duplicates before early stop');
      assert.equal(sse2.terminalStatus.stopped_early, true, 'Expected stopped_early=true when earlyStopOnDuplicates=true');
      assert.equal(
        sse2.logs.some((entry) => typeof entry.meta?.delayMs === 'number'),
        false,
        'Early stop on Round 0 must exit before scrolling'
      );
      assert.ok(
        sse2.logs.some((entry) => /dihentikan lebih awal|berhenti lebih awal/i.test(entry.message ?? '')),
        'Expected early-stop log entry on Threads Run #2'
      );

      // Re-run #3 default manual mode (skipExisting=true, earlyStopOnDuplicates=false):
      // Keep THCODE001..THCODE038 (38 items, > 15!) in SQLite -> must skip all 35 on Round 0, scroll to Page 2, skip 3 more (38 total), and collect 10 new posts (THCODE039..048)
      sqlite
        .prepare(
          `DELETE FROM raw_posts WHERE source = 'threads' AND external_id > 'THCODE038'`
        )
        .run();
      const run3Res = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 10,
          headless: true,
          skipExisting: true,
          earlyStopOnDuplicates: false,
        }),
      });
      const run3Json = (await run3Res.json()) as { jobId: number };
      const sse3 = await waitForJobViaSse(baseUrl, run3Json.jobId, 30_000);
      assert.equal(sse3.terminalStatus.status, 'completed');
      assert.equal(sse3.terminalStatus.items_found, 10, 'Expected 10 new posts filling maxItems quota past 38 duplicates');
      assert.equal(sse3.terminalStatus.inserted_count, 10, 'Expected 10 new Threads posts (THCODE039..048) inserted');
      assert.equal(sse3.terminalStatus.duplicate_count, 38, 'Expected 38 existing Threads posts skipped in-flight');
      assert.equal(sse3.terminalStatus.stopped_early, false, 'Expected stopped_early=false when earlyStopOnDuplicates=false');
      assert.ok(
        sse3.logs.some((entry) => /melewati 35 post lama.*lanjut scroll/i.test(entry.message ?? '')),
        'Expected informative log showing Threads skipped 35 old posts on Round 0 and continued scrolling'
      );

      // Re-run #4 skipExisting=false: falls back to SQLite onConflictDoNothing()
      const run4Res = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 10,
          headless: true,
          skipExisting: false,
        }),
      });
      const run4Json = (await run4Res.json()) as { jobId: number };
      const sse4 = await waitForJobViaSse(baseUrl, run4Json.jobId, 30_000);
      assert.equal(sse4.terminalStatus.status, 'completed');
      assert.equal(sse4.terminalStatus.items_found, 10);
      assert.equal(sse4.terminalStatus.inserted_count, 0, 'Expected 0 new rows when skipExisting=false on duplicates');
      assert.equal(sse4.terminalStatus.duplicate_count, 10, 'Expected 10 DB duplicates skipped');

      console.log(
        `[smoke:phase5] PASS: Threads network interception, hard-cap 50, random scroll delay (${delayMs}ms) & Smart Deduplication (earlyStopOnDuplicates=true, manual dig past 38 duplicates, skipExisting=false) verified`
      );
    }

    // 6. CLI login:social --platform=x + X Clean DOM Selector Fallback
    {
      const loginX = await runNpmLoginSocial(
        repoRoot,
        ['--platform=x', '--auto-close-ms=1500'],
        { X_LOGIN_URL: `${mockBase}/x-login` }
      );
      assert.equal(
        loginX.status,
        0,
        `login:social --platform=x failed (code=${loginX.status}): ${loginX.stderr}`
      );

      const xStartTime = Date.now();
      const runXRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'x',
          keyword: 'kasir umkm',
          maxItems: 5,
          headless: true,
        }),
      });
      assert.equal(runXRes.status, 202);
      const runXJson = (await runXRes.json()) as { jobId: number };
      const sseX = await waitForJobViaSse(baseUrl, runXJson.jobId, 30_000);
      const xElapsedMs = Date.now() - xStartTime;
      assert.equal(
        sseX.terminalStatus.status,
        'completed',
        `Expected X DOM fallback scrape to complete, got error: ${sseX.terminalStatus.error}`
      );
      assert.equal(
        sseX.terminalStatus.items_found,
        5,
        'Expected 5 tweets extracted via attribute-less X DOM fallback (without data-testid="tweet" / "tweetText")'
      );
      assert.equal(sseX.terminalStatus.inserted_count, 5, 'Expected 5 new X posts inserted');
      assert.equal(isBrowserBusy(), false, 'browserLock must be released after X run');

      const diagNetLog = sseX.logs.find((l) =>
        (l.message ?? '').includes('SearchTimelineEmpty')
      );
      assert.ok(
        diagNetLog,
        'Expected Round 0 network diagnostic log to include intercepted JSON pathname SearchTimelineEmpty'
      );

      const xRows = db
        .select()
        .from(rawPosts)
        .all()
        .filter((r) => r.source === 'x');
      assert.equal(xRows.length, 5, 'Expected 5 X rows in SQLite raw_posts');
      for (const row of xRows) {
        assert.ok(row.url.includes('/status/'), `Expected /status/ URL, got ${row.url}`);
        assert.ok(
          row.content.startsWith('Keluhan X #'),
          `Expected clean tweet text without handle/header noise, got: "${row.content}"`
        );
        assert.ok(
          !row.content.includes('@founder_id_'),
          `Tweet content must not include handle line: "${row.content}"`
        );
      }
      console.log(
        `[smoke:phase5] PASS: login:social --platform=x & attribute-less X DOM fallback (Tiers 2/3/4, 0 data-testid, ${xElapsedMs}ms) + JSON pathname diagnostic verified`
      );

      // 6a. X multi-scroll past 15 duplicates when skipExisting=true & earlyStopOnDuplicates=false (default)
      db.insert(rawPosts)
        .values(
          Array.from({ length: 15 }, (_, idx) => {
            const n = idx + 1;
            const id = `1900000000000000${String(n).padStart(2, '0')}`;
            return {
              source: 'x',
              external_id: id,
              url: `https://x.com/x_dig_${n}/status/${id}`,
              content: `Keluhan X Lama #${n}: Sudah pernah disimpan di SQLite sebelumnya.`,
              rating_or_score: 5,
              posted_at: '2026-12-18T01:00:00.000Z',
              is_analyzed: false,
            };
          })
        )
        .onConflictDoNothing()
        .run();

      const runXDigRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'x',
          keyword: 'gali_next_x',
          maxItems: 4,
          headless: true,
          skipExisting: true,
        }),
      });
      assert.equal(runXDigRes.status, 202);
      const runXDigJson = (await runXDigRes.json()) as { jobId: number };
      const sseXDig = await waitForJobViaSse(baseUrl, runXDigJson.jobId, 45_000);
      assert.equal(sseXDig.terminalStatus.status, 'completed', `X dig job failed: ${sseXDig.terminalStatus.error}`);
      assert.equal(sseXDig.terminalStatus.items_found, 4, 'Expected 4 new X tweets collected after scrolling past 15 duplicates');
      assert.equal(sseXDig.terminalStatus.inserted_count, 4, 'Expected 4 new X tweets inserted');
      assert.equal(sseXDig.terminalStatus.duplicate_count, 15, 'Expected all 15 old X tweets skipped');
      assert.equal(sseXDig.terminalStatus.stopped_early, false);
      assert.ok(
        sseXDig.logs.some((entry) => /melewati 7 post lama \(total skipped=15\), lanjut scroll/i.test(entry.message ?? '')),
        'Expected informative X Round 1 log showing 7 old posts skipped (total skipped=15) and continuing scroll'
      );

      // 6a-1b. X sort='top' + timeFilter='month' with earlyStopOnDuplicates=true:
      // Must omit f=live, include since:YYYY-MM-DD, skip all 15 old posts without premature early stop, and collect 4 new posts!
      sqlite
        .prepare(
          `DELETE FROM raw_posts WHERE source = 'x' AND external_id IN ('190000000000000016','190000000000000017','190000000000000018','190000000000000019')`
        )
        .run();
      lastXSearchReqUrl = '';
      const runXTopRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'x',
          keyword: 'gali_next_x',
          sort: 'top',
          timeFilter: 'month',
          maxItems: 4,
          headless: true,
          skipExisting: true,
          earlyStopOnDuplicates: true,
        }),
      });
      assert.equal(runXTopRes.status, 202);
      const runXTopJson = (await runXTopRes.json()) as { jobId: number };
      const sseXTop = await waitForJobViaSse(baseUrl, runXTopJson.jobId, 45_000);
      assert.equal(
        sseXTop.terminalStatus.status,
        'completed',
        `X top sort-aware job failed: ${sseXTop.terminalStatus.error}`
      );
      assert.ok(
        lastXSearchReqUrl && !lastXSearchReqUrl.includes('f=live'),
        `Expected X sort=top search URL without f=live, got: ${lastXSearchReqUrl}`
      );
      assert.ok(
        decodeURIComponent(lastXSearchReqUrl).includes('since:'),
        `Expected X timeFilter=month search URL to include since:YYYY-MM-DD, got: ${lastXSearchReqUrl}`
      );
      assert.equal(
        sseXTop.terminalStatus.items_found,
        4,
        'Expected 4 new X tweets on sort=top even with earlyStopOnDuplicates=true'
      );
      assert.equal(sseXTop.terminalStatus.inserted_count, 4, 'Expected 4 new X tweets inserted on sort=top');
      assert.equal(
        sseXTop.terminalStatus.duplicate_count,
        15,
        'Expected all 15 old X tweets skipped on sort=top without early stop'
      );
      assert.equal(
        sseXTop.terminalStatus.stopped_early,
        false,
        'Expected stopped_early=false on X sort=top even when earlyStopOnDuplicates=true'
      );

      // Clean up the 19 extra X dig rows so Raw Posts UI check below still sees the 5 original X rows
      sqlite
        .prepare(`DELETE FROM raw_posts WHERE source = 'x' AND external_id LIKE '1900000000000000%'`)
        .run();
      console.log(
        '[smoke:phase5] PASS: X multi-scroll past 15 duplicates & sort=top + timeFilter=month sort-aware non-early-stop verified'
      );

      // 6a-2. X Round 0 empty-page diagnostic (url/title/body) + 1x reload recovery on "Something went wrong. Try reloading."
      const runXReloadRes = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'x',
          keyword: 'transient_x_reload',
          maxItems: 1,
          headless: true,
        }),
      });
      assert.equal(runXReloadRes.status, 202);
      const runXReloadJson = (await runXReloadRes.json()) as { jobId: number };
      const sseXReload = await waitForJobViaSse(baseUrl, runXReloadJson.jobId, 45_000);
      assert.equal(
        sseXReload.terminalStatus.status,
        'completed',
        `X transient reload recovery job failed: ${sseXReload.terminalStatus.error}`
      );
      assert.equal(
        sseXReload.terminalStatus.items_found,
        1,
        'Expected 1 X tweet recovered after 1x reload on transient error page'
      );
      assert.equal(xTransientReloadHits, 2, `Expected exactly 2 hits (initial + 1 reload), got ${xTransientReloadHits}`);
      assert.ok(
        sseXReload.logs.some(
          (entry) =>
            (entry.message ?? '').includes('title="X Transient Error"') &&
            (entry.message ?? '').includes('Something went wrong. Try reloading.')
        ),
        'Expected Round 0 empty-page diagnostic log to include url, title, and body snippet'
      );
      assert.ok(
        sseXReload.logs.some((entry) => /1x reload/i.test(entry.message ?? '')),
        'Expected 1x reload recovery log entry on transient X error'
      );
      sqlite
        .prepare(`DELETE FROM raw_posts WHERE source = 'x' AND external_id = '199900000000000001'`)
        .run();
      console.log(
        '[smoke:phase5] PASS: X Round 0 empty-page diagnostics (url/title/body) & 1x transient error reload recovery verified'
      );
    }

    // 6b. Reddit multi-subreddit .rss 404 split fallback (max 3 first subreddits, 1.5s delay)
    {
      const splitStart = Date.now();
      const rssPosts = await scrapeRedditViaRss({
        subreddits: ['indonesia', 'androidapps', 'apps', 'saas'],
        searchQuery: 'kasir',
        sort: 'new',
        timeFilter: 'year',
        pageLimit: 25,
        maxPages: 1,
        maxItems: 10,
        userAgent: 'athena-smoke-test',
        baseUrl: `${mockBase}/reddit-rss`,
        targetDesc: 'r/indonesia+androidapps+apps+saas',
        log: () => {},
      });
      const splitElapsedMs = Date.now() - splitStart;
      assert.equal(rssPosts.length, 3, `Expected 3 posts from first 3 split subreddits, got ${rssPosts.length}`);
      assert.ok(
        splitElapsedMs >= 2900,
        `Expected >= 3000ms total delay for 3 split subreddits (2 x 1500ms), got ${splitElapsedMs}ms`
      );
      assert.ok(rssPosts.some((p) => p.content.includes('[r/indonesia]')));
      assert.ok(rssPosts.some((p) => p.content.includes('[r/androidapps]')));
      assert.ok(rssPosts.some((p) => p.content.includes('[r/apps]')));
      assert.ok(!rssPosts.some((p) => p.content.includes('[r/saas]')), 'Should cap split to first 3 subreddits');
      console.log(
        `[smoke:phase5] PASS: Reddit multi-subreddit .rss 404 split fallback verified (3/4 subs, ${splitElapsedMs}ms)`
      );
    }

    // 7. Frontend UI E2E Verification (Scrape & Console + Raw Posts)
    {
      const browser = await chromium.launch({ headless: true });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];

      try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();

        await page.route('https://fonts.googleapis.com/**', (route) =>
          route.fulfill({ status: 200, contentType: 'text/css', body: '' })
        );
        await page.route('https://fonts.gstatic.com/**', (route) =>
          route.fulfill({ status: 200, contentType: 'font/woff2', body: '' })
        );

        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(baseUrl, { waitUntil: 'networkidle' });
        await page.getByRole('tab', { name: /Scrape & Console/ }).click();

        // Switch to Threads
        await page.getByRole('button', { name: 'Threads', exact: true }).click();
        await page.getByTestId('social-status-threads').getByText('Profil Siap').waitFor({ state: 'visible' });
        await page.getByTestId('social-status-x').getByText('Profil Siap').waitFor({ state: 'visible' });
        await page.getByTestId('social-safety-warning').getByText(/Maks 50 item\/run/).waitFor({ state: 'visible' });

        const maxAttr = await page.locator('#scrape-max-items').getAttribute('max');
        assert.equal(maxAttr, '50', `Expected max="50" on #scrape-max-items for Threads, got ${maxAttr}`);

        const skipExistingToggle = page.locator('#scrape-skip-existing');
        assert.equal(
          await skipExistingToggle.isChecked(),
          true,
          'Expected "Lewati Postingan Lama" toggle to be checked by default'
        );
        await page
          .getByText('Skip data yang sudah ada di DB dan lanjut cari postingan berikutnya')
          .waitFor({ state: 'visible' });

        const earlyStopToggle = page.locator('#scrape-early-stop-duplicates');
        assert.equal(
          await earlyStopToggle.isChecked(),
          false,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be unchecked (OFF) by default in manual form'
        );
        assert.equal(
          await earlyStopToggle.isDisabled(),
          false,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be enabled when "Lewati Postingan Lama" is ON'
        );
        await page.locator('label[for="scrape-skip-existing"]').click();
        assert.equal(
          await earlyStopToggle.isDisabled(),
          true,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be disabled when "Lewati Postingan Lama" is OFF'
        );
        await page.locator('label[for="scrape-skip-existing"]').click();
        assert.equal(
          await earlyStopToggle.isDisabled(),
          false,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be re-enabled when "Lewati Postingan Lama" is ON'
        );

        // Verify Threads sort dropdown & sort-aware early stop toggle behavior
        await page.locator('#threads-sort').waitFor({ state: 'visible' });
        await page.locator('#threads-sort').selectOption('top');
        assert.equal(
          await earlyStopToggle.isDisabled(),
          true,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be disabled when Threads sort=top'
        );
        await page.locator('#threads-sort').selectOption('recent');
        assert.equal(
          await earlyStopToggle.isDisabled(),
          false,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be re-enabled when Threads sort=recent'
        );

        // Switch to X (Twitter) and verify Sort & Rentang Waktu dropdowns
        await page.getByRole('button', { name: 'X (Twitter)', exact: true }).click();
        await page.getByLabel(/Keyword Keluhan \(X\)/).waitFor({ state: 'visible' });
        await page.locator('#x-sort').waitFor({ state: 'visible' });
        await page.locator('#x-time-filter').waitFor({ state: 'visible' });
        await page.getByText(/since:YYYY-MM-DD/).waitFor({ state: 'visible' });

        // Switch to Google Play Store and verify Urutan Ulasan dropdown + sort-aware toggle
        await page.getByRole('button', { name: 'Google Play Store', exact: true }).click();
        await page.locator('#ps-sort').waitFor({ state: 'visible' });
        await page.locator('#ps-sort').selectOption('helpfulness');
        assert.equal(
          await earlyStopToggle.isDisabled(),
          true,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be disabled when Play Store sort=helpfulness'
        );
        await page.locator('#ps-sort').selectOption('newest');
        assert.equal(
          await earlyStopToggle.isDisabled(),
          false,
          'Expected "Berhenti Cepat Saat Duplikat" toggle to be enabled when Play Store sort=newest'
        );

        // Switch to Reddit and verify optional Reddit session status card + Headless Playwright toggle
        await page.getByRole('button', { name: 'Reddit (.json)', exact: true }).click();
        const redditCard = page.getByTestId('social-status-reddit');
        await redditCard.getByText('Sesi Reddit (Opsional, untuk atasi 403/VPN)').waitFor({ state: 'visible' });
        await redditCard.getByText('Belum Login').waitFor({ state: 'visible' });
        await redditCard.getByRole('button', { name: 'Copy' }).waitFor({ state: 'visible' });

        const redditHeadlessToggle = page.locator('#reddit-headless');
        const redditHeadlessLabel = page.locator('label[for="reddit-headless"]');
        await redditHeadlessLabel.waitFor({ state: 'visible' });
        assert.equal(
          await redditHeadlessToggle.isChecked(),
          true,
          'Expected #reddit-headless toggle to be checked by default'
        );
        await page
          .getByText('Background (saat fallback browser aktif)')
          .waitFor({ state: 'visible' });

        await redditHeadlessLabel.click();
        assert.equal(
          await redditHeadlessToggle.isChecked(),
          false,
          'Expected #reddit-headless toggle to switch to non-headless after click'
        );
        await page
          .getByText('Tampilkan browser (saat fallback browser aktif)')
          .waitFor({ state: 'visible' });

        await redditHeadlessLabel.click();
        assert.equal(
          await redditHeadlessToggle.isChecked(),
          true,
          'Expected #reddit-headless toggle to switch back to headless after second click'
        );

        // Switch to Raw Posts and filter by Threads and X
        await page.getByRole('tab', { name: /Raw Posts/ }).click();
        const region = page.getByRole('region', { name: 'Tabel Raw Posts' });
        await region.waitFor({ state: 'visible' });

        await page.getByRole('button', { name: 'X', exact: true }).click();
        await region.getByText(/Keluhan X #1/).waitFor({ state: 'visible' });
        assert.equal(await region.locator('tbody tr').count(), 5, 'Expected 5 X posts in Raw Posts table');

        await page.getByRole('button', { name: 'Threads', exact: true }).click();
        await region.getByText(/Keluhan Threads #/).first().waitFor({ state: 'visible' });

        assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);
        assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
        console.log('[smoke:phase5] PASS: Frontend Threads/X UI, session indicators, max-50 warning & Raw Posts filters verified (0 errors)');
        await context.close();
      } finally {
        await browser.close();
      }
    }
  } finally {
    delete process.env.THREADS_BASE_URL;
    delete process.env.X_BASE_URL;
    await new Promise<void>((resolve) => mockSocialServer.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
    fs.rmSync(smokeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

run().catch((err) => {
  console.error('[smoke:phase5] FAILED:', err);
  process.exit(1);
});
