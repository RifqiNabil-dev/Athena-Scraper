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

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke:phase5] Server listening on ${baseUrl}`);

  // Local mock server for Threads & X (login, unauth redirect, GraphQL network interception, DOM fallback)
  let threadsAuthMode: 'unauthenticated' | 'authenticated' = 'unauthenticated';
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

    // X search page (DOM Fallback only — no GraphQL API calls!)
    if (reqUrl.startsWith('/x/search')) {
      const tweetsHtml = Array.from({ length: 5 }, (_, idx) => {
        const n = idx + 1;
        return `
        <article data-testid="tweet" role="article">
          <a href="/founder_id_${n}/status/18691000000000000${n}">
            <time datetime="2026-12-19T0${n}:00:00.000Z">2h</time>
          </a>
          <div data-testid="tweetText">Keluhan X #${n}: Susah banget cari aplikasi pembukuan kasir UMKM yang bisa jalan 100% offline tanpa langganan mahal.</div>
          <button data-testid="like" aria-label="${n * 7} Likes">${n * 7}</button>
        </article>`;
      }).join('\n');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <body data-social-authenticated="true">
    <nav><button data-testid="SideNav_AccountSwitcher_Button">Account</button></nav>
    <main data-testid="primaryColumn">${tweetsHtml}</main>
  </body>
</html>`);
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
    // 1. Check GET /api/social/status initially (no profiles created)
    {
      const res = await fetch(`${baseUrl}/api/social/status`);
      assert.equal(res.status, 200, 'Expected 200 on GET /api/social/status');
      const body = (await res.json()) as {
        maxItemsCap: number;
        profiles: {
          threads: { path: string };
          x: { path: string };
        };
        threads: { exists: boolean; initialized: boolean; path: string };
        x: { exists: boolean; initialized: boolean; path: string };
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

      // Re-run to verify SQLite deduplication
      const run2Res = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'threads',
          keyword: 'kasir offline',
          maxItems: 20,
          headless: true,
        }),
      });
      const run2Json = (await run2Res.json()) as { jobId: number };
      const sse2 = await waitForJobViaSse(baseUrl, run2Json.jobId, 30_000);
      assert.equal(sse2.terminalStatus.status, 'completed');
      assert.equal(sse2.terminalStatus.inserted_count, 0, 'Expected 0 new rows on duplicate re-run');
      assert.equal(sse2.terminalStatus.duplicate_count, 20, 'Expected 20 duplicates skipped');
      console.log(
        `[smoke:phase5] PASS: Threads network interception, hard-cap 50, random scroll delay (${delayMs}ms) & deduplication verified`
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
      assert.equal(
        sseX.terminalStatus.status,
        'completed',
        `Expected X DOM fallback scrape to complete, got error: ${sseX.terminalStatus.error}`
      );
      assert.equal(sseX.terminalStatus.items_found, 5, 'Expected 5 tweets extracted via DOM fallback');
      assert.equal(sseX.terminalStatus.inserted_count, 5, 'Expected 5 new X posts inserted');
      assert.equal(isBrowserBusy(), false, 'browserLock must be released after X run');

      const xRows = db
        .select()
        .from(rawPosts)
        .all()
        .filter((r) => r.source === 'x');
      assert.equal(xRows.length, 5, 'Expected 5 X rows in SQLite raw_posts');
      assert.ok(xRows[0].url.includes('/status/'), `Expected /status/ URL, got ${xRows[0].url}`);
      console.log('[smoke:phase5] PASS: login:social --platform=x & X clean DOM fallback verified');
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

        // Switch to X (Twitter)
        await page.getByRole('button', { name: 'X (Twitter)', exact: true }).click();
        await page.getByLabel(/Keyword Keluhan \(X\)/).waitFor({ state: 'visible' });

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
