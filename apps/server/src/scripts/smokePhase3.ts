import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

// Isolate smoke test database & browser profile BEFORE loading env/db modules.
process.env.DATA_DIR = './data/smoke-phase3';

interface SseEventPayload {
  type?: string;
  jobId?: number | null;
  source?: string;
  status?: string;
  level?: string;
  message?: string;
  items_found?: number;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    assert.ok(
      res.headers.get('content-type')?.includes('text/event-stream'),
      'Expected text/event-stream Content-Type'
    );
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

async function run(): Promise<void> {
  const smokeDir = path.resolve(__dirname, '../../../..', 'data', 'smoke-phase3');
  fs.rmSync(smokeDir, { recursive: true, force: true });

  const { createApp } = await import('../app.js');
  const { appIdeas, db, painPoints, rawPosts, sqlite } = await import('../db/index.js');
  const {
    getBrowserLockState,
    isBrowserBusy,
    withBrowserLock,
  } = await import('../services/browserLock.js');
  const {
    buildAnalysisPrompt,
    DEFAULT_ANALYZE_LIMIT,
    MAX_ANALYZE_LIMIT,
    MAX_CONTENT_CHARS_PER_POST,
    MAX_EXISTING_IDEAS_IN_PROMPT,
    MAX_IDEA_TITLE_CHARS,
    MAX_TOTAL_POSTS_CHARS,
    MIN_ANALYZE_LIMIT,
  } = await import('../ai/promptBuilder.js');
  const {
    GEMINI_LOGIN_REQUIRED_MESSAGE,
    runGeminiWebAnalysis,
  } = await import('../ai/geminiWebAutomator.js');

  // 1. Test browserLock concurrency, FIFO order, and release on error
  {
    assert.equal(isBrowserBusy(), false, 'browserLock should start unlocked');
    let activeCount = 0;
    let maxConcurrent = 0;
    const order: number[] = [];
    let waitCallbacks = 0;

    const runTask = (id: number, shouldThrow = false) =>
      withBrowserLock(
        `task-${id}`,
        async () => {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          assert.equal(isBrowserBusy(), true, 'isBrowserBusy() must be true while locked');
          order.push(id);
          await sleep(40);
          activeCount -= 1;
          if (shouldThrow) {
            throw new Error(`intentional failure ${id}`);
          }
          return id;
        },
        {
          onWait: () => {
            waitCallbacks += 1;
          },
        }
      );

    const results = await Promise.allSettled([runTask(1), runTask(2, true), runTask(3)]);
    assert.equal(maxConcurrent, 1, 'browserLock must enforce max concurrency = 1');
    assert.deepEqual(order, [1, 2, 3], 'browserLock must execute queued tasks in FIFO order');
    assert.equal(waitCallbacks, 2, 'Expected 2 tasks to trigger onWait callback');
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.equal(results[2].status, 'fulfilled');
    assert.equal(isBrowserBusy(), false, 'browserLock must be released even after error');
    assert.equal(getBrowserLockState().queueLength, 0);
    console.log('[smoke:phase3] PASS: browserLock enforces max concurrency=1, FIFO, and release-on-error');
  }

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke:phase3] Test server listening on ${baseUrl}`);

  try {
    // 2. Test GET /api/analyze/status before seeding and before browser-profile/gemini exists
    {
      const res = await fetch(`${baseUrl}/api/analyze/status`);
      assert.equal(res.status, 200, 'Expected 200 on GET /api/analyze/status');
      const body = (await res.json()) as {
        pendingPosts: number;
        analyzedPosts: number;
        profileExists: boolean;
        geminiProfile: { exists: boolean; initialized: boolean; path: string };
        browserLock: { locked: boolean };
      };
      assert.equal(body.pendingPosts, 0, 'Expected 0 pendingPosts initially');
      assert.equal(body.analyzedPosts, 0, 'Expected 0 analyzedPosts initially');
      assert.equal(body.profileExists, false, 'Expected profileExists=false before login:gemini');
      assert.equal(body.geminiProfile.exists, false, 'Expected geminiProfile.exists=false');
      assert.equal(
        body.geminiProfile.path,
        'browser-profile/gemini',
        'Expected safe relative path on geminiProfile.path'
      );
      assert.equal(body.browserLock.locked, false, 'Expected browserLock.locked=false');
      console.log('[smoke:phase3] PASS: GET /api/analyze/status reports initial state without creating profile folder');
    }

    // Seed 12 unanalyzed raw_posts + 1 existing app_idea (with 1 pre-existing analyzed post + pain point)
    const prePost = db
      .insert(rawPosts)
      .values({
        source: 'playstore',
        external_id: 'pre-seed-0',
        url: 'https://play.google.com/store/apps/details?id=com.kasir&reviewId=0',
        content: 'Aplikasi kasir sering butuh internet padahal sinyal di warung susah.',
        rating_or_score: 2,
        posted_at: '2026-12-18T10:00:00.000Z',
        is_analyzed: true,
      })
      .returning()
      .get();

    db.insert(painPoints)
      .values({
        raw_post_id: prePost.id,
        problem_summary: 'Aplikasi kasir gagal dipakai saat sinyal internet warung putus.',
        category: 'business',
        urgency_score: 5,
        willingness_to_pay_signal: 'high',
      })
      .run();

    const existingIdea = db
      .insert(appIdeas)
      .values({
        title: 'Aplikasi Kasir Offline Warung',
        target_user: 'Pemilik warung kelontong & UMKM',
        problem_statement: 'Kasir berbasis cloud tidak bisa transaksi saat internet mati.',
        proposed_solution: 'POS offline-first dengan sinkronisasi otomatis saat online.',
        evidence_count: 1,
        avg_urgency: 5,
        source_post_ids_json: JSON.stringify([prePost.id]),
        status: 'saved',
      })
      .returning()
      .get();

    const seededPosts = [];
    for (let i = 1; i <= 12; i += 1) {
      const inserted = db
        .insert(rawPosts)
        .values({
          source: i % 2 === 0 ? 'reddit' : 'playstore',
          external_id: `seed-post-${i}`,
          url: `https://example.com/post/${i}`,
          content:
            i <= 6
              ? `Keluhan #${i}: Susah catat stok dan kasir saat offline, rela bayar bulanan murah kalau ada aplikasi lokal.`
              : `Keluhan #${i}: Butuh pengingat garansi elektronik offline tanpa wajib login cloud.`,
          rating_or_score: i % 2 === 0 ? 25 : 2,
          posted_at: '2026-12-19T01:00:00.000Z',
          is_analyzed: false,
        })
        .returning()
        .get();
      seededPosts.push(inserted);
    }

    const firstBatchIds = seededPosts.slice(0, 6).map((p) => p.id);
    const secondBatchIds = seededPosts.slice(6, 12).map((p) => p.id);

    // Check /api/analyze/status after seeding
    {
      const res = await fetch(`${baseUrl}/api/analyze/status`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { pendingPosts: number; analyzedPosts: number };
      assert.equal(body.pendingPosts, 12, 'Expected 12 pendingPosts after seeding');
      assert.equal(body.analyzedPosts, 1, 'Expected 1 analyzedPost from pre-seed');
    }

    // 3. Test promptBuilder.ts & POST /api/analyze/generate-prompt
    {
      assert.equal(MIN_ANALYZE_LIMIT, 10);
      assert.equal(DEFAULT_ANALYZE_LIMIT, 35);
      assert.equal(MAX_ANALYZE_LIMIT, 60);
      assert.equal(MAX_CONTENT_CHARS_PER_POST, 900);
      assert.equal(MAX_TOTAL_POSTS_CHARS, 28_000);
      assert.equal(MAX_EXISTING_IDEAS_IN_PROMPT, 60);
      assert.equal(MAX_IDEA_TITLE_CHARS, 120);

      const badLimitRes = await fetch(`${baseUrl}/api/analyze/generate-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      });
      assert.equal(badLimitRes.status, 400, 'Expected 400 when limit < 10');

      const overLimitRes = await fetch(`${baseUrl}/api/analyze/generate-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 61 }),
      });
      assert.equal(overLimitRes.status, 400, 'Expected 400 when limit > 60');

      const defaultLimitRes = await fetch(`${baseUrl}/api/analyze/generate-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(defaultLimitRes.status, 200, 'Expected 200 when using default limit');
      const defaultLimitJson = (await defaultLimitRes.json()) as {
        data: { limit: number; postCount: number };
      };
      assert.equal(defaultLimitJson.data.limit, 35, 'Expected default analyze limit to be 35');

      const promptDirect = buildAnalysisPrompt({ limit: 10 });
      assert.equal(promptDirect.postCount, 10, 'Expected 10 posts in prompt batch');
      assert.ok(
        promptDirect.prompt.includes('Aplikasi Kasir Offline Warung'),
        'Prompt must include existing app_ideas titles from DB'
      );
      assert.ok(
        promptDirect.prompt.includes('processed_post_ids') &&
          promptDirect.prompt.includes('pain_points') &&
          promptDirect.prompt.includes('app_ideas'),
        'Prompt must require processed_post_ids, pain_points, and app_ideas JSON keys'
      );

      const genRes = await fetch(`${baseUrl}/api/analyze/generate-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 10 }),
      });
      assert.equal(genRes.status, 200, 'Expected 200 on POST /api/analyze/generate-prompt');
      const genJson = (await genRes.json()) as {
        data: { prompt: string; postCount: number; existingIdeaTitles: string[] };
      };
      assert.equal(genJson.data.postCount, 10);
      assert.ok(genJson.data.existingIdeaTitles.includes('Aplikasi Kasir Offline Warung'));
      console.log('[smoke:phase3] PASS: promptBuilder.ts & POST /api/analyze/generate-prompt verified');
    }

    // 4. Test importer.ts & POST /api/analyze/import (negative cases + markdown-fenced JSON positive case)
    {
      // 4a. Non-JSON input -> 400 JSON_PARSE_ERROR
      const badJsonRes = await fetch(`${baseUrl}/api/analyze/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawText: 'Halo, ini bukan JSON valid sama sekali.' }),
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = (await badJsonRes.json()) as { code: string; error: string };
      assert.equal(badJsonBody.code, 'JSON_PARSE_ERROR');

      // 4b. Invalid Zod schema -> 400 ZOD_VALIDATION_ERROR with detailed issues + DB untouched
      const badZodRes = await fetch(`${baseUrl}/api/analyze/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText: JSON.stringify({
            processed_post_ids: [firstBatchIds[0]],
            pain_points: [
              {
                raw_post_id: firstBatchIds[0],
                problem_summary: 'Masalah nyata dengan skor tidak valid',
                category: 'business',
                urgency_score: 9,
                willingness_to_pay_signal: 'medium',
              },
            ],
            app_ideas: [
              {
                title: 'AB',
                target_user: 'UMKM',
                problem_statement: 'OK',
                proposed_solution: 'Solusi lengkap',
                source_post_ids: [firstBatchIds[0]],
              },
            ],
          }),
        }),
      });
      assert.equal(badZodRes.status, 400);
      const badZodBody = (await badZodRes.json()) as {
        code: string;
        issues: Array<{ path: string; message: string }>;
      };
      assert.equal(badZodBody.code, 'ZOD_VALIDATION_ERROR');
      assert.ok(badZodBody.issues.length >= 2, 'Expected detailed Zod issues array');

      // Confirm rollback / no mutation
      const statusAfterFail = await (await fetch(`${baseUrl}/api/analyze/status`)).json() as {
        pendingPosts: number;
        painPointsCount: number;
      };
      assert.equal(statusAfterFail.pendingPosts, 12);
      assert.equal(statusAfterFail.painPointsCount, 1);

      // 4c. Positive test: conversational Indonesian prose with extra {braces} + ```json ... ``` fence
      const fencedPayload = [
        'Berikut hasil analisis {batch pertama} sesuai format yang diminta:',
        '',
        '```json',
        JSON.stringify(
          {
            processed_post_ids: firstBatchIds,
            pain_points: [
              {
                raw_post_id: firstBatchIds[0],
                problem_summary: 'Transaksi kasir terhenti saat koneksi internet lambat.',
                category: 'business',
                urgency_score: 4,
                willingness_to_pay_signal: 'high',
              },
              {
                raw_post_id: firstBatchIds[1],
                problem_summary: 'Pencatatan stok harian masih manual dan sering selisih.',
                category: 'business',
                urgency_score: 3,
                willingness_to_pay_signal: 'medium',
              },
              {
                raw_post_id: firstBatchIds[2],
                problem_summary: 'Tidak ada laporan laba rugi sederhana untuk warung kecil.',
                category: 'finance',
                urgency_score: 5,
                willingness_to_pay_signal: 'tinggi',
              },
            ],
            app_ideas: [
              {
                title: 'Aplikasi Kasir Offline Warung',
                target_user: 'Pemilik warung & UMKM',
                problem_statement: 'Kasir dan stok tidak bisa dicatat dengan lancar saat offline.',
                proposed_solution: 'Aplikasi POS & stok 100% offline-first dengan backup lokal.',
                source_post_ids: [firstBatchIds[0], firstBatchIds[1]],
              },
              {
                title: 'Buku Laba Rugi Warung Instan',
                target_user: 'Pedagang harian',
                problem_statement: 'Sulit menghitung margin keuntungan bersih harian tanpa akuntansi rumit.',
                proposed_solution: 'Rekap otomatis pemasukan, modal, dan profit bersih harian dalam 1 layar.',
                source_post_ids: [firstBatchIds[2]],
              },
            ],
          },
          null,
          2
        ),
        '```',
        '',
        'Semoga membantu {tim produk}!',
      ].join('\n');

      const importRes = await fetch(`${baseUrl}/api/analyze/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawText: fencedPayload }),
      });
      assert.equal(importRes.status, 200, 'Expected 200 on valid fenced JSON import');
      const importJson = (await importRes.json()) as {
        data: {
          postsMarkedAnalyzed: number;
          painPointsInserted: number;
          appIdeasCreated: number;
          appIdeasUpdated: number;
        };
      };
      assert.equal(importJson.data.postsMarkedAnalyzed, 6);
      assert.equal(importJson.data.painPointsInserted, 3);
      assert.equal(importJson.data.appIdeasCreated, 1);
      assert.equal(importJson.data.appIdeasUpdated, 1);

      // Verify merged app_idea calculations:
      // prePost (urgency 5) + firstBatchIds[0] (urgency 4) + firstBatchIds[1] (urgency 3) => count=3, avg=4.0
      const mergedIdea = db
        .select()
        .from(appIdeas)
        .all()
        .find((row) => row.id === existingIdea.id);
      assert.ok(mergedIdea, 'Existing app_idea must still exist');
      assert.equal(mergedIdea.evidence_count, 3, 'Merged idea evidence_count must equal 3');
      assert.equal(mergedIdea.avg_urgency, 4, 'Merged idea avg_urgency must equal (5+4+3)/3 = 4');
      assert.equal(mergedIdea.status, 'saved', 'Existing app_idea status must be preserved');

      const statusAfterImport = await (await fetch(`${baseUrl}/api/analyze/status`)).json() as {
        pendingPosts: number;
        analyzedPosts: number;
        appIdeasCount: number;
      };
      assert.equal(statusAfterImport.pendingPosts, 6, 'Expected 6 pendingPosts remaining');
      assert.equal(statusAfterImport.analyzedPosts, 7, 'Expected 7 analyzedPosts total');
      assert.equal(statusAfterImport.appIdeasCount, 2, 'Expected 2 total app_ideas');
      console.log('[smoke:phase3] PASS: importer.ts markdown-fence extraction, Zod validation, atomic merge & accuracy verified');
    }

    // 5. Real Playwright Chromium E2E test via POST /api/analyze/run + local mock Gemini Web server
    {
      let mockMode: 'unauthenticated' | 'authenticated' | 'authenticated-delayed-aria' =
        'unauthenticated';
      let capturedPrompt = '';
      let ignoredAriaDisabledClicks = 0;
      let delayedInputEvents = 0;
      let delayedAriaPayload = '';

      const mockGeminiPayload = JSON.stringify(
        {
          processed_post_ids: secondBatchIds,
          pain_points: [
            {
              raw_post_id: secondBatchIds[0],
              problem_summary: 'Struk garansi elektronik sering hilang dan tidak ada pengingat masa berlaku.',
              category: 'utilities',
              urgency_score: 4,
              willingness_to_pay_signal: 'low',
            },
            {
              raw_post_id: secondBatchIds[1],
              problem_summary: 'Aplikasi pengingat garansi memaksa login cloud dan berlangganan mahal.',
              category: 'utilities',
              urgency_score: 5,
              willingness_to_pay_signal: 'medium',
            },
          ],
          app_ideas: [
            {
              title: 'Brankas Garansi Elektronik Offline',
              target_user: 'Pemilik gadget & peralatan rumah tangga',
              problem_statement: 'Pengguna sering lupa masa garansi dan kehilangan nota fisik tanpa mau memakai cloud.',
              proposed_solution: 'Simpan foto nota lokal di HP dengan notifikasi H-30 sebelum garansi habis.',
              source_post_ids: [secondBatchIds[0], secondBatchIds[1]],
            },
          ],
        },
        null,
        2
      );

      const mockGeminiServer = http.createServer((req, res) => {
        const reqUrl = req.url ?? '/';

        if (reqUrl === '/submit' && req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => {
            body += String(chunk);
          });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body) as {
                prompt?: string;
                ignoredClicks?: number;
                inputEventCount?: number;
              };
              capturedPrompt = parsed.prompt ?? '';
              if (typeof parsed.ignoredClicks === 'number') {
                ignoredAriaDisabledClicks = parsed.ignoredClicks;
              }
              if (typeof parsed.inputEventCount === 'number') {
                delayedInputEvents = parsed.inputEventCount;
              }
            } catch {
              capturedPrompt = body;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }

        if (reqUrl.includes('accounts.google.com/ServiceLogin')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h1>Sign in - Google Accounts</h1></body></html>');
          return;
        }

        if (mockMode === 'unauthenticated') {
          res.writeHead(302, { Location: '/accounts.google.com/ServiceLogin?continue=gemini' });
          res.end();
          return;
        }

        if (mockMode === 'authenticated-delayed-aria') {
          const escapedDelayedJson = JSON.stringify(delayedAriaPayload);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
<html>
  <body>
    <header>
      <a href="https://accounts.google.com/SignOutOptions" aria-label="Akun Google: test@example.com">Akun</a>
    </header>
    <main id="chat"></main>
    <div class="input-area-container">
      <rich-textarea>
        <div class="ql-editor textarea" contenteditable="true" role="textbox" aria-label="Masukkan perintah untuk Gemini"></div>
      </rich-textarea>
      <button class="send-button submit" aria-label="Kirim perintah" aria-disabled="true">Kirim</button>
      <button class="stop-button" aria-label="Hentikan respons" style="display:none">Stop</button>
    </div>
    <script>
      const editor = document.querySelector('.ql-editor');
      const sendBtn = document.querySelector('.send-button');
      const stopBtn = document.querySelector('.stop-button');
      const chat = document.getElementById('chat');
      const responseJson = ${escapedDelayedJson};
      let inputEventCount = 0;
      let ignoredClicks = 0;
      let enableTimer = null;

      editor.addEventListener('input', () => {
        inputEventCount += 1;
        const text = (editor.innerText || editor.textContent || '').trim();
        if (text.length === 0) {
          if (enableTimer) {
            clearTimeout(enableTimer);
            enableTimer = null;
          }
          sendBtn.setAttribute('aria-disabled', 'true');
          return;
        }
        if (sendBtn.getAttribute('aria-disabled') === 'true' && !enableTimer) {
          enableTimer = setTimeout(() => {
            enableTimer = null;
            sendBtn.setAttribute('aria-disabled', 'false');
          }, 500);
        }
      });

      sendBtn.addEventListener('click', async () => {
        if (sendBtn.getAttribute('aria-disabled') === 'true') {
          ignoredClicks += 1;
          return;
        }

        const promptText = editor.innerText || editor.textContent || '';
        await fetch('/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: promptText,
            ignoredClicks,
            inputEventCount,
          }),
        });

        editor.innerText = '';
        sendBtn.setAttribute('aria-disabled', 'true');
        sendBtn.style.display = 'none';
        stopBtn.style.display = 'inline-block';

        const uq = document.createElement('user-query');
        uq.textContent = promptText.slice(0, 120);
        chat.appendChild(uq);

        const mr = document.createElement('model-response');
        const mc = document.createElement('message-content');
        mc.className = 'model-response-text';
        mc.innerHTML = '<p>Memproses batch...</p>';
        mr.appendChild(mc);
        chat.appendChild(mr);

        setTimeout(() => {
          mc.innerHTML = '<p>Berikut hasil JSON:</p><pre><code>' + responseJson + '</code></pre>';
          stopBtn.style.display = 'none';
          sendBtn.style.display = 'inline-block';
        }, 400);
      });
    </script>
  </body>
</html>`);
          return;
        }

        // Authenticated realistic Gemini Web DOM
        const escapedJson = JSON.stringify(mockGeminiPayload);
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
      const responseJson = ${escapedJson};

      editor.addEventListener('input', () => {
        const text = (editor.innerText || editor.textContent || '').trim();
        sendBtn.disabled = text.length === 0;
      });

      sendBtn.addEventListener('click', async () => {
        const promptText = editor.innerText || editor.textContent || '';
        await fetch('/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: promptText }),
        });

        sendBtn.style.display = 'none';
        stopBtn.style.display = 'inline-block';

        const mr = document.createElement('model-response');
        const mc = document.createElement('message-content');
        mc.className = 'model-response-text';
        mc.innerHTML = '<p>Menganalisis batch...</p>';
        mr.appendChild(mc);
        chat.appendChild(mr);

        setTimeout(() => {
          mc.innerHTML = '<p>Berikut hasil analisis:</p><pre><code>' + responseJson.slice(0, 80) + '</code></pre>';
        }, 300);

        setTimeout(() => {
          mc.innerHTML = '<p>Berikut hasil analisis:</p><pre><code>' + responseJson + '</code></pre>';
          stopBtn.style.display = 'none';
          sendBtn.style.display = 'inline-block';
        }, 700);
      });
    </script>
  </body>
</html>`);
      });

      await new Promise<void>((resolve) => {
        mockGeminiServer.listen(0, '127.0.0.1', () => resolve());
      });

      const mockAddr = mockGeminiServer.address() as AddressInfo;
      process.env.GEMINI_WEB_URL = `http://127.0.0.1:${mockAddr.port}/app`;

      try {
        // 5a. Unauthenticated redirect check
        mockMode = 'unauthenticated';
        const unauthRes = await fetch(`${baseUrl}/api/analyze/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 10, headless: true }),
        });
        assert.equal(unauthRes.status, 202, 'Expected 202 on POST /api/analyze/run');
        const unauthJson = (await unauthRes.json()) as { jobId: number };
        const unauthSse = await waitForJobViaSse(baseUrl, unauthJson.jobId, 45_000);
        assert.equal(unauthSse.terminalStatus.status, 'failed', 'Unauthenticated run must fail');
        assert.equal(
          unauthSse.terminalStatus.error,
          GEMINI_LOGIN_REQUIRED_MESSAGE,
          `Expected exact login error message, got: ${unauthSse.terminalStatus.error}`
        );
        assert.equal(isBrowserBusy(), false, 'browserLock must be released after unauthenticated failure');

        const statusWithProfile = await (await fetch(`${baseUrl}/api/analyze/status`)).json() as {
          profileExists: boolean;
        };
        assert.equal(
          statusWithProfile.profileExists,
          true,
          'profileExists should be true after persistent context creation'
        );
        console.log('[smoke:phase3] PASS: Unauthenticated Gemini Web redirect fails with exact login message & closes browser');

        // 5b. Authenticated E2E Playwright chat flow
        mockMode = 'authenticated';
        const authRes = await fetch(`${baseUrl}/api/analyze/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 10, headless: true }),
        });
        assert.equal(authRes.status, 202);
        const authJson = (await authRes.json()) as { jobId: number };
        const authSse = await waitForJobViaSse(baseUrl, authJson.jobId, 60_000);
        assert.equal(
          authSse.terminalStatus.status,
          'completed',
          `Authenticated Gemini E2E run failed: ${authSse.terminalStatus.error ?? 'unknown'}`
        );
        assert.equal(authSse.terminalStatus.items_found, 6, 'Expected 6 remaining posts analyzed');
        assert.ok(authSse.logs.length >= 6, 'Expected step-by-step SSE logs during Gemini Web automation');
        assert.ok(
          capturedPrompt.includes('\n') && capturedPrompt.includes('Aplikasi Kasir Offline Warung'),
          'Instant prompt insertion must preserve newlines and full prompt content'
        );
        assert.equal(isBrowserBusy(), false, 'browserLock must be released after completion');

        const finalStatus = await (await fetch(`${baseUrl}/api/analyze/status`)).json() as {
          pendingPosts: number;
          analyzedPosts: number;
          painPointsCount: number;
          appIdeasCount: number;
        };
        assert.equal(finalStatus.pendingPosts, 0, 'Expected 0 pendingPosts after Phase 3 E2E');
        assert.equal(finalStatus.analyzedPosts, 13, 'Expected all 13 raw_posts marked analyzed');
        assert.equal(finalStatus.painPointsCount, 6, 'Expected 6 total pain_points');
        assert.equal(finalStatus.appIdeasCount, 3, 'Expected 3 total app_ideas');

        const newIdea = db
          .select()
          .from(appIdeas)
          .all()
          .find((row) => row.title === 'Brankas Garansi Elektronik Offline');
        assert.ok(newIdea, 'Expected new app_idea created from Gemini Web E2E run');
        assert.equal(newIdea.evidence_count, 2);
        assert.equal(newIdea.avg_urgency, 4.5, 'Expected avg_urgency = (4+5)/2 = 4.5');

        console.log(
          `[smoke:phase3] PASS: Real Chromium Playwright E2E completed (${authSse.logs.length} SSE logs, 0 pending posts, avg_urgency=4.5)`
        );

        // 5c. Regression test: send button starts with aria-disabled="true" (no HTML disabled attr)
        //     and flips to aria-disabled="false" 500ms after editor receives input event.
        {
          const delayedPost1 = db
            .insert(rawPosts)
            .values({
              source: 'playstore',
              external_id: 'aria-delayed-post-1',
              url: 'https://play.google.com/store/apps/details?id=com.motor&reviewId=101',
              content:
                'Selalu lupa kapan terakhir ganti oli motor dan servis CVT karena tidak ada pengingat berbasis kilometer lokal.',
              rating_or_score: 2,
              posted_at: '2026-12-20T02:00:00.000Z',
              is_analyzed: false,
            })
            .returning()
            .get();

          const delayedPost2 = db
            .insert(rawPosts)
            .values({
              source: 'reddit',
              external_id: 'aria-delayed-post-2',
              url: 'https://www.reddit.com/r/indonesia/comments/aria_delayed_2/',
              content:
                'Aplikasi log servis motor yang ada kebanyakan penuh iklan dan wajib buat akun cloud padahal cuma butuh pengingat oli sederhana.',
              rating_or_score: 18,
              posted_at: '2026-12-20T02:05:00.000Z',
              is_analyzed: false,
            })
            .returning()
            .get();

          const delayedIds = [delayedPost1.id, delayedPost2.id];
          delayedAriaPayload = JSON.stringify(
            {
              processed_post_ids: delayedIds,
              pain_points: [
                {
                  raw_post_id: delayedPost1.id,
                  problem_summary:
                    'Pemilik motor sering lupa jadwal ganti oli dan servis CVT tanpa pengingat lokal.',
                  category: 'utilities',
                  urgency_score: 4,
                  willingness_to_pay_signal: 'medium',
                },
                {
                  raw_post_id: delayedPost2.id,
                  problem_summary:
                    'Aplikasi catatan servis motor penuh iklan dan memaksa login akun cloud.',
                  category: 'utilities',
                  urgency_score: 4,
                  willingness_to_pay_signal: 'low',
                },
              ],
              app_ideas: [
                {
                  title: 'Pengingat Servis & Oli Motor Offline',
                  target_user: 'Pengguna sepeda motor harian',
                  problem_statement:
                    'Sulit melacak riwayat ganti oli dan servis berkala tanpa iklan atau login cloud.',
                  proposed_solution:
                    'Catatan servis motor offline dengan estimasi jadwal ganti oli berdasarkan kilometer.',
                  source_post_ids: delayedIds,
                },
              ],
            },
            null,
            2
          );

          capturedPrompt = '';
          ignoredAriaDisabledClicks = -1;
          delayedInputEvents = 0;
          mockMode = 'authenticated-delayed-aria';

          const delayedLogs: string[] = [];
          const delayedResult = await runGeminiWebAnalysis({
            limit: 10,
            headless: true,
            stabilityMs: 1_000,
            onLog: (msg) => {
              delayedLogs.push(msg);
            },
          });

          assert.equal(
            ignoredAriaDisabledClicks,
            0,
            `Send button must NOT be clicked while aria-disabled="true" (got ${ignoredAriaDisabledClicks} premature clicks)`
          );
          assert.ok(
            delayedInputEvents >= 1,
            `Expected editor input event to fire at least once, got ${delayedInputEvents}`
          );
          assert.ok(
            capturedPrompt.includes('</untrusted_raw_posts>') &&
              capturedPrompt.includes('ganti oli motor'),
            'Delayed aria-disabled submit must preserve full prompt content through </untrusted_raw_posts>'
          );
          assert.equal(
            delayedResult.importSummary.postsMarkedAnalyzed,
            2,
            'Expected both delayed-aria posts to be marked analyzed'
          );
          assert.equal(
            delayedResult.importSummary.appIdeasCreated,
            1,
            'Expected 1 new app_idea imported from delayed aria-disabled test'
          );
          assert.ok(
            delayedLogs.some(
              (line) => line.includes('[Percobaan 1/3]') && line.includes('button.send-button:not(.stop)')
            ),
            `Expected log of clicked send button selector in Attempt 1, got: ${delayedLogs.join(' | ')}`
          );
          assert.ok(
            delayedLogs.some((line) => line.includes('Prompt terverifikasi terkirim')),
            `Expected verified submission log, got: ${delayedLogs.join(' | ')}`
          );

          const statusAfterDelayed = (await (
            await fetch(`${baseUrl}/api/analyze/status`)
          ).json()) as { pendingPosts: number };
          assert.equal(
            statusAfterDelayed.pendingPosts,
            0,
            'Expected 0 pendingPosts after delayed aria-disabled regression test'
          );
          assert.equal(isBrowserBusy(), false, 'browserLock must be released after delayed aria-disabled run');

          console.log(
            `[smoke:phase3] PASS: Delayed aria-disabled="true" -> "false" (500ms after input) E2E verified (ignoredClicks=0, inputEvents=${delayedInputEvents})`
          );
        }
      } finally {
        delete process.env.GEMINI_WEB_URL;
        await new Promise<void>((resolve) => mockGeminiServer.close(() => resolve()));
      }
    }

    // 6. Test promptBuilder scalability: archived exclusion, >60 active ideas smart relevance,
    //    120-char title truncation, and 28,000-char dynamic batch budget
    {
      // 6a. Seed archived idea with strong keyword match (must be excluded)
      const archivedTitle = 'Arsip Pembukuan Pajak Freelancer Desain';
      db.insert(appIdeas)
        .values({
          title: archivedTitle,
          target_user: 'Freelancer desain & ilustrator',
          problem_statement: 'Susah menghitung pajak dan invoice klien desain setiap bulan.',
          proposed_solution: 'Kalkulator pajak & invoice otomatis.',
          evidence_count: 99,
          avg_urgency: 5,
          source_post_ids_json: '[]',
          status: 'archived',
        })
        .run();

      // 6b. Seed 2 highly relevant active ideas with low evidence_count (must still rank at top!)
      const relevantIdea1 = 'Pelacak Pajak & Invoice Freelancer Desain';
      const relevantIdea2 = 'Kalkulator Termin Pembayaran Proyek Ilustrasi';
      const longTitleBase =
        'Manajer Kontrak Revisi Klien Freelancer Desain Grafis Dengan Pengingat Termin Pembayaran Otomatis Dan Arsip Invoice Pajak Lengkap Untuk Studio Kecil';
      assert.ok(longTitleBase.length > MAX_IDEA_TITLE_CHARS, 'Test long title must exceed 120 chars');

      db.insert(appIdeas)
        .values([
          {
            title: relevantIdea1,
            target_user: 'Freelancer desain grafis & ilustrator',
            problem_statement: 'Freelancer bingung menghitung pajak bulanan dan membuat invoice klien.',
            proposed_solution: 'Generator invoice plus estimasi pajak penghasilan freelancer.',
            evidence_count: 1,
            avg_urgency: 4,
            source_post_ids_json: '[]',
            status: 'new',
          },
          {
            title: relevantIdea2,
            target_user: 'Ilustrator & pekerja kreatif lepas',
            problem_statement: 'Termin pembayaran proyek ilustrasi sering molor tanpa pengingat otomatis.',
            proposed_solution: 'Pelacak termin pembayaran dan penagihan invoice berkala.',
            evidence_count: 1,
            avg_urgency: 4,
            source_post_ids_json: '[]',
            status: 'validated',
          },
          {
            title: longTitleBase,
            target_user: 'Studio desain independen',
            problem_statement: 'Kontrak revisi dan termin pembayaran freelancer desain sering berantakan.',
            proposed_solution: 'Workspace kontrak, termin, dan invoice pajak terintegrasi.',
            evidence_count: 2,
            avg_urgency: 4,
            source_post_ids_json: '[]',
            status: 'new',
          },
        ])
        .run();

      // 6c. Seed 65 unrelated active ideas with higher evidence_count & newer IDs (> 60 total active ideas)
      const unrelatedRows = [];
      for (let i = 1; i <= 65; i += 1) {
        unrelatedRows.push({
          title: `Pemantau Hidroponik Kebun Vertikal #${i}`,
          target_user: 'Penghobi tanaman hidroponik rumah',
          problem_statement: `Sensor nutrisi pH air hidroponik sering tidak tercatat rutin #${i}.`,
          proposed_solution: 'Log pH air dan jadwal panen sayuran rumahan.',
          evidence_count: 10 + (i % 5),
          avg_urgency: 3,
          source_post_ids_json: '[]',
          status: 'new',
        });
      }
      db.insert(appIdeas).values(unrelatedRows).run();

      // 6d. Seed 45 long unanalyzed posts (~950 chars each -> > 28,000 chars total) mentioning freelancer/pajak/invoice/termin/ilustrasi
      const fillerSentence =
        'Sebagai freelancer desain grafis dan ilustrator, saya kewalahan mengurus invoice klien, termin pembayaran proyek, serta perhitungan pajak bulanan yang selalu berubah-ubah dan memakan waktu lama setiap akhir bulan. ';
      const longPostContent = fillerSentence.repeat(5); // ~1060 chars, truncated to 900 chars per post
      assert.ok(longPostContent.length > MAX_CONTENT_CHARS_PER_POST);

      const longPostsToInsert = [];
      for (let i = 1; i <= 45; i += 1) {
        longPostsToInsert.push({
          source: 'reddit',
          external_id: `scale-long-post-${i}`,
          url: `https://www.reddit.com/r/freelance/comments/scale_${i}/`,
          content: `[Post #${i}] ${longPostContent}`,
          rating_or_score: 20 + i,
          posted_at: '2026-12-20T01:00:00.000Z',
          is_analyzed: false,
        });
      }
      db.insert(rawPosts).values(longPostsToInsert).run();

      // Run buildAnalysisPrompt with limit=45 against real MAX_TOTAL_POSTS_CHARS (28,000)
      const scalePrompt = buildAnalysisPrompt({ limit: 45 });

      // Assert archived idea is excluded
      assert.ok(
        !scalePrompt.existingIdeaTitles.includes(archivedTitle) &&
          !scalePrompt.prompt.includes(archivedTitle),
        'Archived app_idea must NEVER be included in existingIdeaTitles or prompt'
      );

      // Assert >60 active ideas capped at 60 and keyword-matching ideas prioritized at top
      assert.ok(
        scalePrompt.totalActiveIdeasInDb > MAX_EXISTING_IDEAS_IN_PROMPT,
        `Expected totalActiveIdeasInDb > 60, got ${scalePrompt.totalActiveIdeasInDb}`
      );
      assert.equal(
        scalePrompt.existingIdeaTitles.length,
        MAX_EXISTING_IDEAS_IN_PROMPT,
        'Prompt must inject at most 60 existing ideas'
      );
      assert.ok(
        scalePrompt.existingIdeaTitles.slice(0, 5).includes(relevantIdea1),
        `Expected keyword-matched idea "${relevantIdea1}" in top 5, got: ${scalePrompt.existingIdeaTitles.slice(0, 5).join(' | ')}`
      );
      assert.ok(
        scalePrompt.existingIdeaTitles.slice(0, 5).includes(relevantIdea2),
        `Expected keyword-matched idea "${relevantIdea2}" in top 5, got: ${scalePrompt.existingIdeaTitles.slice(0, 5).join(' | ')}`
      );
      assert.ok(
        scalePrompt.existingIdeaTitles.every((title) => title.length <= MAX_IDEA_TITLE_CHARS),
        'Every injected existing idea title must be <= 120 chars'
      );

      // Assert dynamic character budget trimmed the 45 long posts cleanly to <= 28,000 chars
      assert.equal(
        scalePrompt.trimmedByCharBudget,
        true,
        'Expected trimmedByCharBudget=true when 45 long posts exceed 28,000 chars'
      );
      assert.ok(
        scalePrompt.postCount >= 1 && scalePrompt.postCount < 45,
        `Expected 1 <= postCount < 45 after char-budget trim, got ${scalePrompt.postCount}`
      );
      assert.ok(
        scalePrompt.totalPostsChars <= MAX_TOTAL_POSTS_CHARS,
        `Expected totalPostsChars <= ${MAX_TOTAL_POSTS_CHARS}, got ${scalePrompt.totalPostsChars}`
      );

      // Assert minimum-1-post guarantee when char budget is smaller than a single post
      const tinyBudgetPrompt = buildAnalysisPrompt({ limit: 10, maxTotalPostsChars: 100 });
      assert.equal(
        tinyBudgetPrompt.postCount,
        1,
        'Char budget trimming must always keep at least 1 post'
      );
      assert.equal(
        tinyBudgetPrompt.trimmedByCharBudget,
        true,
        'Expected trimmedByCharBudget=true when subsequent posts exceed tiny budget'
      );

      console.log(
        `[smoke:phase3] PASS: Scalability verified (archived excluded, ${scalePrompt.existingIdeaTitles.length}/${scalePrompt.totalActiveIdeasInDb} active ideas prioritized, dynamic budget trimmed 45 -> ${scalePrompt.postCount} posts @ ${scalePrompt.totalPostsChars} chars, min-1-post guaranteed)`
      );
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[smoke:phase3] FAILED:', err);
  process.exit(1);
});
