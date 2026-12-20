import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';

// Isolate smoke test database, scheduler.json & browser profiles BEFORE loading env/db/app modules.
process.env.DATA_DIR = './data/smoke-phase6';
process.env.NODE_ENV = 'production';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SchedulerApiResponse {
  data: {
    enabled: boolean;
    cronExpression: string;
    timezone: string;
    source: string;
    target: string;
    playstoreSort: string;
    redditSort: string;
    redditTimeFilter: string;
    threadsSort: string;
    xSort: string;
    xTimeFilter: string;
    maxItems: number;
    skipExisting: boolean;
    earlyStopOnDuplicates: boolean;
    autoAnalyze: boolean;
    analyzeLimit: number;
    lastRunAt: string | null;
    lastRunStatus: string;
    lastRunSummary: string | null;
    lastScrapeJobId: number | null;
    lastAnalyzeJobId: number | null;
  };
  runtime: {
    taskScheduled: boolean;
    isRunning: boolean;
    nextRunAt: string | null;
    configPath: string;
    browserLock: {
      locked: boolean;
      activeHolder: string | null;
      queueLength: number;
    };
  };
}

function extractPostIdsFromPrompt(prompt: string): number[] {
  const ids = new Set<number>();
  const patterns = [
    /"id"\s*:\s*(\d+)/g,
    /POST_ID\s*[:#]\s*(\d+)/gi,
    /\[#?(\d+)\]/g,
  ];
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(prompt)) !== null) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  return Array.from(ids).sort((a, b) => a - b);
}

async function run(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const smokeDir = path.join(repoRoot, 'data', 'smoke-phase6');
  const webDistIndex = path.join(repoRoot, 'apps', 'web', 'dist', 'index.html');

  assert.ok(
    fs.existsSync(webDistIndex),
    `Expected built frontend at ${webDistIndex}. Run "npm run build" first.`
  );

  fs.rmSync(smokeDir, { recursive: true, force: true });

  const { createApp } = await import('../app.js');
  const { appIdeas, db, painPoints, rawPosts, sqlite } = await import('../db/index.js');
  const { paths } = await import('../config/paths.js');
  const {
    acquireBrowserLock,
    getBrowserLockState,
    isBrowserBusy,
  } = await import('../services/browserLock.js');
  const { initScheduler, stopScheduler } = await import('../services/scheduler.js');

  initScheduler();

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Mock HTTP server for X search + Gemini Web chat
  const mockServer = http.createServer((req, res) => {
    const reqUrl = req.url || '/';

    if (reqUrl.startsWith('/search')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <body>
    <main>
      <article data-testid="tweet">
        <a href="/umkm_a/status/901">time</a>
        <div data-testid="tweetText">Susah banget cari aplikasi kasir warung offline yang tidak butuh internet terus.</div>
      </article>
      <article data-testid="tweet">
        <a href="/umkm_b/status/902">time</a>
        <div data-testid="tweetText">Stok warung sering selisih karena aplikasi kasir yang ada terlalu ribet dan lemot.</div>
      </article>
    </main>
  </body>
</html>`);
      return;
    }

    if (reqUrl === '/submit' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { prompt?: string };
          const postIds = extractPostIdsFromPrompt(parsed.prompt ?? '');
          const effectiveIds = postIds.length > 0 ? postIds : [1, 2];
          const responsePayload = {
            processed_post_ids: effectiveIds,
            pain_points: [
              {
                raw_post_id: effectiveIds[0],
                problem_summary:
                  'Pemilik warung kesulitan memakai aplikasi kasir saat internet mati.',
                category: 'business',
                urgency_score: 5,
                willingness_to_pay_signal: 'high',
              },
            ],
            app_ideas: [
              {
                title: 'Kasir Warung Offline Kilat',
                target_user: 'Pemilik warung & UMKM kelontong',
                problem_statement:
                  'Aplikasi kasir saat ini bergantung pada internet dan terlalu rumit untuk stok harian.',
                proposed_solution:
                  'Aplikasi kasir offline-first ultra ringan dengan pencatatan stok 1 ketuk.',
                source_post_ids: effectiveIds,
              },
            ],
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ responseJson: JSON.stringify(responsePayload) }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid' }));
        }
      });
      return;
    }

    if (reqUrl.startsWith('/app')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <body>
    <header>
      <a href="https://accounts.google.com/SignOutOptions" aria-label="Google Account: test@example.com">Account</a>
    </header>
    <main id="chat"></main>
    <div class="input-area-container">
      <rich-textarea>
        <div class="ql-editor textarea" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"></div>
      </rich-textarea>
      <button class="send-button" aria-label="Send message" disabled>Send</button>
      <button class="stop-button" aria-label="Stop response" style="display:none">Stop</button>
    </div>
    <script>
      const editor = document.querySelector('.ql-editor');
      const sendBtn = document.querySelector('.send-button');
      const stopBtn = document.querySelector('.stop-button');
      const chat = document.getElementById('chat');

      editor.addEventListener('input', () => {
        const text = (editor.innerText || editor.textContent || '').trim();
        sendBtn.disabled = text.length === 0;
      });

      sendBtn.addEventListener('click', async () => {
        const promptText = editor.innerText || editor.textContent || '';
        const res = await fetch('/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: promptText }),
        });
        const data = await res.json();
        const responseJson = data.responseJson;

        sendBtn.style.display = 'none';
        stopBtn.style.display = 'inline-block';

        const mr = document.createElement('model-response');
        const mc = document.createElement('message-content');
        mc.className = 'model-response-text';
        mc.innerHTML = '<p>Menganalisis...</p>';
        mr.appendChild(mc);
        chat.appendChild(mr);

        setTimeout(() => {
          mc.innerHTML = '<p>Hasil analisis:</p><pre><code>' + responseJson + '</code></pre>';
          stopBtn.style.display = 'none';
          sendBtn.style.display = 'inline-block';
        }, 400);
      });
    </script>
  </body>
</html>`);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockAddr = mockServer.address() as AddressInfo;
  const mockBase = `http://127.0.0.1:${mockAddr.port}`;
  process.env.X_BASE_URL = mockBase;
  process.env.GEMINI_WEB_URL = `${mockBase}/app`;

  try {
    // 1. Verify initScheduler() created scheduler.json & GET/PUT /api/scheduler validation
    assert.ok(
      fs.existsSync(paths.schedulerFile),
      `Expected scheduler.json at ${paths.schedulerFile}`
    );

    const getRes = await fetch(`${baseUrl}/api/scheduler`);
    assert.equal(getRes.status, 200);
    const initialState = (await getRes.json()) as SchedulerApiResponse;
    assert.equal(initialState.data.enabled, false);
    assert.equal(initialState.data.cronExpression, '0 9 * * 1');
    assert.equal(initialState.data.analyzeLimit, 35, 'Expected default scheduler analyzeLimit=35');
    assert.equal(initialState.data.skipExisting, true, 'Expected default scheduler skipExisting=true');
    assert.equal(
      initialState.data.earlyStopOnDuplicates,
      true,
      'Expected default scheduler earlyStopOnDuplicates=true'
    );
    assert.equal(initialState.data.playstoreSort, 'newest', 'Expected default playstoreSort=newest');
    assert.equal(initialState.data.threadsSort, 'recent', 'Expected default threadsSort=recent');
    assert.equal(initialState.data.xSort, 'latest', 'Expected default xSort=latest');
    assert.equal(initialState.data.xTimeFilter, 'all', 'Expected default xTimeFilter=all');
    assert.equal(initialState.runtime.taskScheduled, false);
    assert.equal(
      initialState.runtime.configPath,
      'scheduler.json',
      'Expected safe relative runtime.configPath'
    );

    // Verify legacy scheduler.json with analyzeLimit=100 & missing skipExisting/earlyStopOnDuplicates/sort/time fields is safely migrated without resetting other fields
    const {
      skipExisting: _omittedSkip,
      earlyStopOnDuplicates: _omittedEarlyStop,
      playstoreSort: _omittedPsSort,
      threadsSort: _omittedThreadsSort,
      xSort: _omittedXSort,
      xTimeFilter: _omittedXTime,
      ...legacyBase
    } = initialState.data;
    const legacyPayload = {
      ...legacyBase,
      cronExpression: '0 8 * * *',
      target: 'legacy-migrated-target',
      analyzeLimit: 100,
    };
    fs.writeFileSync(paths.schedulerFile, JSON.stringify(legacyPayload, null, 2), 'utf8');
    const migratedState = initScheduler();
    assert.equal(
      migratedState.data.analyzeLimit,
      60,
      `Expected legacy analyzeLimit=100 to be clamped to 60, got ${migratedState.data.analyzeLimit}`
    );
    assert.equal(
      migratedState.data.skipExisting,
      true,
      'Expected missing skipExisting in legacy scheduler.json to migrate safely to true'
    );
    assert.equal(
      migratedState.data.earlyStopOnDuplicates,
      true,
      'Expected missing earlyStopOnDuplicates in legacy scheduler.json to migrate safely to true'
    );
    assert.equal(
      migratedState.data.playstoreSort,
      'newest',
      'Expected missing playstoreSort in legacy scheduler.json to migrate safely to newest'
    );
    assert.equal(
      migratedState.data.threadsSort,
      'recent',
      'Expected missing threadsSort in legacy scheduler.json to migrate safely to recent'
    );
    assert.equal(
      migratedState.data.xSort,
      'latest',
      'Expected missing xSort in legacy scheduler.json to migrate safely to latest'
    );
    assert.equal(
      migratedState.data.xTimeFilter,
      'all',
      'Expected missing xTimeFilter in legacy scheduler.json to migrate safely to all'
    );
    assert.equal(
      migratedState.data.target,
      'legacy-migrated-target',
      'Legacy analyzeLimit migration must preserve existing target without resetting config'
    );
    assert.equal(
      migratedState.data.cronExpression,
      '0 8 * * *',
      'Legacy analyzeLimit migration must preserve existing cronExpression'
    );

    // Verify saving & reloading custom playstoreSort, threadsSort, xSort, xTimeFilter via PUT /api/scheduler + initScheduler()
    const saveSortRes = await fetch(`${baseUrl}/api/scheduler`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playstoreSort: 'helpfulness',
        threadsSort: 'top',
        xSort: 'top',
        xTimeFilter: 'month',
      }),
    });
    assert.equal(saveSortRes.status, 200, 'PUT /api/scheduler with sort & timeFilter fields must return 200');
    const savedSortState = (await saveSortRes.json()) as SchedulerApiResponse;
    assert.equal(savedSortState.data.playstoreSort, 'helpfulness');
    assert.equal(savedSortState.data.threadsSort, 'top');
    assert.equal(savedSortState.data.xSort, 'top');
    assert.equal(savedSortState.data.xTimeFilter, 'month');

    const reloadedSortState = initScheduler();
    assert.equal(reloadedSortState.data.playstoreSort, 'helpfulness');
    assert.equal(reloadedSortState.data.threadsSort, 'top');
    assert.equal(reloadedSortState.data.xSort, 'top');
    assert.equal(reloadedSortState.data.xTimeFilter, 'month');

    // Restore default config before continuing
    fs.writeFileSync(paths.schedulerFile, JSON.stringify(initialState.data, null, 2), 'utf8');
    initScheduler();

    // Invalid cron must return 400
    const badCronRes = await fetch(`${baseUrl}/api/scheduler`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cronExpression: 'not a valid cron' }),
    });
    assert.equal(badCronRes.status, 400, 'Invalid cron expression must return HTTP 400');

    console.log('[smoke:phase6] PASS: initScheduler, scheduler.json persistence & GET/PUT validation verified');

    // 2. Verify real node-cron execution + browserLock serialization + autoAnalyze Gemini Web chaining
    const xProfileDir = path.join(paths.browserProfileDir, 'x');
    fs.mkdirSync(xProfileDir, { recursive: true });
    fs.writeFileSync(path.join(xProfileDir, 'session.marker'), 'ok', 'utf8');

    const releaseManual = await acquireBrowserLock('manual-lock-test');
    let sawQueuedOnBrowserLock = false;

    try {
      const enableRes = await fetch(`${baseUrl}/api/scheduler`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          cronExpression: '*/1 * * * * *',
          source: 'x',
          target: 'kasir warung',
          maxItems: 2,
          autoAnalyze: true,
          analyzeLimit: 10,
        }),
      });
      assert.equal(enableRes.status, 200);
      const enabledJson = (await enableRes.json()) as SchedulerApiResponse;
      assert.equal(enabledJson.runtime.taskScheduled, true);

      // Wait up to 3.5s while holding manual lock to verify cron job queues on browserLock
      const waitDeadline = Date.now() + 3_500;
      while (Date.now() < waitDeadline) {
        const lockState = getBrowserLockState();
        if (lockState.activeHolder === 'manual-lock-test' && lockState.queueLength >= 1) {
          sawQueuedOnBrowserLock = true;
          break;
        }
        await sleep(100);
      }

      assert.equal(
        getBrowserLockState().activeHolder,
        'manual-lock-test',
        'manual-lock-test must still hold browserLock before release'
      );
      assert.equal(
        sawQueuedOnBrowserLock,
        true,
        'Scheduled Playwright job should wait in browserLock queue while another holder is active'
      );
    } finally {
      releaseManual();
    }

    // Wait for scheduled scrape + chained Gemini Web analysis to finish
    let completedState: SchedulerApiResponse | null = null;
    const runDeadline = Date.now() + 60_000;
    while (Date.now() < runDeadline) {
      const pollRes = await fetch(`${baseUrl}/api/scheduler`);
      const pollJson = (await pollRes.json()) as SchedulerApiResponse;
      if (pollJson.data.lastRunStatus === 'completed' || pollJson.data.lastRunStatus === 'failed') {
        completedState = pollJson;
        break;
      }
      await sleep(350);
    }

    // Immediately disable cron so it does not trigger again
    const disableRes = await fetch(`${baseUrl}/api/scheduler`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disabledJson = (await disableRes.json()) as SchedulerApiResponse;
    assert.equal(disabledJson.runtime.taskScheduled, false);

    assert.ok(completedState, 'Scheduled run did not finish within timeout');
    assert.equal(
      completedState.data.lastRunStatus,
      'completed',
      `Scheduled run failed: ${completedState.data.lastRunSummary ?? 'unknown'}`
    );
    assert.ok(
      completedState.data.lastScrapeJobId && completedState.data.lastScrapeJobId > 0,
      'Expected lastScrapeJobId to be recorded'
    );
    assert.ok(
      completedState.data.lastAnalyzeJobId && completedState.data.lastAnalyzeJobId > 0,
      'Expected lastAnalyzeJobId to be recorded'
    );
    assert.equal(isBrowserBusy(), false, 'browserLock must be released after scheduled run');

    const postsInDb = db.select().from(rawPosts).all();
    assert.equal(postsInDb.length, 2, `Expected 2 scraped X posts, got ${postsInDb.length}`);
    assert.ok(
      postsInDb.every((p) => p.is_analyzed === true),
      'All scraped posts should be marked analyzed after autoAnalyze Gemini Web'
    );
    assert.ok(db.select().from(painPoints).all().length >= 1, 'Expected >= 1 pain_point in DB');
    assert.ok(db.select().from(appIdeas).all().length >= 1, 'Expected >= 1 app_idea in DB');

    console.log(
      '[smoke:phase6] PASS: Real node-cron execution, browserLock queueing & auto-analyze Gemini Web chaining verified'
    );

    // 3. Verify Single-Port Production Static Serving & SPA Fallback
    {
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.ok(rootRes.headers.get('content-type')?.includes('text/html'));
      const rootHtml = await rootRes.text();
      assert.ok(rootHtml.includes('Athena Scraper'), 'Root HTML must contain Athena Scraper');

      const spaRes = await fetch(`${baseUrl}/spa/deep/route`);
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.headers.get('content-type')?.includes('text/html'));
      const spaHtml = await spaRes.text();
      assert.ok(spaHtml.includes('Athena Scraper'), 'SPA fallback must serve index.html');

      const api404Res = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(api404Res.status, 404);
      const api404Json = (await api404Res.json()) as { error?: string };
      assert.equal(api404Json.error, 'API route not found');
      console.log('[smoke:phase6] PASS: Single-port static serving, SPA fallback & /api 404 JSON verified');
    }

    // 4. Frontend Playwright E2E for Auto Scheduler Panel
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

        const panel = page.getByTestId('scheduler-panel');
        await panel.waitFor({ state: 'visible' });

        assert.equal(
          await panel.locator('#scheduler-skip-existing-toggle').isChecked(),
          true,
          'Expected Scheduler "Lewati Postingan Lama" toggle to be checked by default'
        );
        assert.equal(
          await panel.locator('#scheduler-early-stop-toggle').isChecked(),
          true,
          'Expected Scheduler "Berhenti Cepat Saat Duplikat" toggle to be checked (ON) by default'
        );

        // Verify dynamic sort/time dropdowns across all 4 sources in SchedulerPanel
        await panel.locator('#scheduler-source').selectOption('reddit');
        await panel.locator('#scheduler-reddit-sort').waitFor({ state: 'visible' });
        await panel.locator('#scheduler-reddit-time').waitFor({ state: 'visible' });

        await panel.locator('#scheduler-source').selectOption('threads');
        await panel.locator('#scheduler-threads-sort').waitFor({ state: 'visible' });

        await panel.locator('#scheduler-source').selectOption('x');
        await panel.locator('#scheduler-x-sort').waitFor({ state: 'visible' });
        await panel.locator('#scheduler-x-time').waitFor({ state: 'visible' });

        await panel.locator('#scheduler-source').selectOption('playstore');
        await panel.locator('#scheduler-ps-sort').waitFor({ state: 'visible' });
        await panel.locator('#scheduler-ps-sort').selectOption('helpfulness');
        await panel.locator('#scheduler-cron').fill('0 9 * * 1');
        await panel.locator('#scheduler-target').fill('aplikasi pembukuan umkm');
        await panel.getByRole('button', { name: 'Simpan Konfigurasi Jadwal' }).click();
        await panel.getByTestId('scheduler-feedback').getByText(/berhasil disimpan/i).waitFor({
          state: 'visible',
        });

        // Toggle scheduler ON via NeoToggle, verify persisted, then toggle OFF
        await panel.locator('label[for="scheduler-enabled-toggle"]').click();
        await panel.getByTestId('scheduler-feedback').getByText(/diaktifkan/i).waitFor({
          state: 'visible',
        });

        const persistedOn = JSON.parse(fs.readFileSync(paths.schedulerFile, 'utf8')) as {
          enabled: boolean;
          target: string;
          cronExpression: string;
          playstoreSort: string;
        };
        assert.equal(persistedOn.enabled, true);
        assert.equal(persistedOn.target, 'aplikasi pembukuan umkm');
        assert.equal(persistedOn.cronExpression, '0 9 * * 1');
        assert.equal(persistedOn.playstoreSort, 'helpfulness');

        await panel.locator('label[for="scheduler-enabled-toggle"]').click();
        await panel.getByTestId('scheduler-feedback').getByText(/dinonaktifkan/i).waitFor({
          state: 'visible',
        });

        assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);
        assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
        console.log('[smoke:phase6] PASS: Frontend Auto Scheduler UI E2E & persistence verified (0 errors)');
        await context.close();
      } finally {
        await browser.close();
      }
    }

    // 5. Verify production CLI runner works under NODE_ENV=production without tsx
    {
      const runnerPath = path.join(repoRoot, 'apps', 'server', 'scripts', 'run-script.cjs');
      const cliResult = spawnSync(process.execPath, [runnerPath, 'loginSocial', '--help'], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: 'production' },
        encoding: 'utf8',
      });
      assert.equal(
        cliResult.status,
        0,
        `Production CLI runner failed (code=${cliResult.status}): ${cliResult.stderr}`
      );
      assert.ok(
        cliResult.stdout.includes('login:social'),
        `Expected login:social usage output, got: ${cliResult.stdout}`
      );
      console.log('[smoke:phase6] PASS: Production CLI login runner (dist/scripts/*.js) verified');
    }
  } finally {
    stopScheduler();
    delete process.env.X_BASE_URL;
    delete process.env.GEMINI_WEB_URL;
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
    fs.rmSync(smokeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

run().catch((err) => {
  console.error('[smoke:phase6] FAILED:', err);
  process.exit(1);
});
