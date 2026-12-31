import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

// Isolate smoke test database BEFORE loading env/db modules.
process.env.DATA_DIR = './data/smoke-phase2';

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
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForJobViaSse(
  baseUrl: string,
  jobId: number,
  timeoutMs = 60000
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
  const smokeDir = path.resolve(__dirname, '../../../..', 'data', 'smoke-phase2');
  fs.rmSync(smokeDir, { recursive: true, force: true });

  const { createApp } = await import('../app.js');
  const { sqlite } = await import('../db/index.js');

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke:phase2] Test server listening on ${baseUrl}`);

  const globalSseController = new AbortController();
  let globalEventsReceived = 0;

  const globalStreamPromise = (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/logs/stream?replay=0`, {
        headers: { Accept: 'text/event-stream' },
        signal: globalSseController.signal,
      });
      assert.equal(res.status, 200, 'Expected 200 on /api/logs/stream');
      const reader = res.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          if (part.includes('data:')) {
            globalEventsReceived += 1;
          }
        }
      }
    } catch {
      // Expected AbortError when closing global stream on teardown
    }
  })();

  try {
    // 1. Zod validation check
    const badRes = await fetch(`${baseUrl}/api/jobs/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'playstore',
        target: 'com.whatsapp',
        minRating: 5,
        maxRating: 1,
      }),
    });
    assert.equal(badRes.status, 400, 'Expected 400 for invalid minRating > maxRating');
    console.log('[smoke:phase2] PASS: POST /api/jobs/run rejects invalid payload with 400');

    // 2. Play Store App ID Run #1
    const psRun1Res = await fetch(`${baseUrl}/api/jobs/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'playstore',
        target: 'com.whatsapp',
        lang: 'id',
        country: 'id',
        minRating: 1,
        maxRating: 3,
        maxItems: 6,
      }),
    });
    assert.equal(psRun1Res.status, 202, 'Expected 202 on Play Store job start');
    const psRun1Json = (await psRun1Res.json()) as { jobId: number };
    assert.ok(psRun1Json.jobId > 0, 'Expected positive jobId');

    const psSse1 = await waitForJobViaSse(baseUrl, psRun1Json.jobId);
    assert.equal(
      psSse1.terminalStatus.status,
      'completed',
      `Play Store Run #1 failed: ${psSse1.terminalStatus.error ?? 'unknown error'}`
    );
    assert.ok(
      (psSse1.terminalStatus.items_found ?? 0) > 0,
      'Play Store Run #1 should find at least 1 review'
    );
    assert.ok(psSse1.logs.length > 0, 'Play Store Run #1 should emit SSE log entries');

    // 3. Play Store Keyword Search mode
    const psSearchRes = await fetch(`${baseUrl}/api/jobs/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'playstore',
        target: 'kalkulator',
        mode: 'search',
        maxApps: 1,
        lang: 'id',
        country: 'id',
        minRating: 1,
        maxRating: 3,
        maxItems: 5,
      }),
    });
    assert.equal(psSearchRes.status, 202, 'Expected 202 on Play Store keyword search job');
    const psSearchJson = (await psSearchRes.json()) as { jobId: number };
    const psSearchSse = await waitForJobViaSse(baseUrl, psSearchJson.jobId);
    assert.equal(
      psSearchSse.terminalStatus.status,
      'completed',
      `Play Store keyword search failed: ${psSearchSse.terminalStatus.error ?? 'unknown error'}`
    );

    const psPostsRes = await fetch(`${baseUrl}/api/posts?source=playstore&limit=50`);
    const psPostsJson = (await psPostsRes.json()) as {
      data: Array<{ external_id: string; url: string; content: string; rating_or_score: number }>;
      total: number;
    };
    assert.ok(psPostsJson.total > 0, 'Expected Play Store posts stored in SQLite');
    for (const post of psPostsJson.data) {
      assert.ok(post.external_id.length > 0, 'Play Store external_id must be non-empty');
      assert.ok(post.url.startsWith('https://'), 'Play Store url must be valid HTTPS');
      assert.ok(post.content.length > 0, 'Play Store content must be non-empty');
      assert.ok(
        post.rating_or_score >= 1 && post.rating_or_score <= 3,
        `Play Store rating ${post.rating_or_score} outside 1..3 filter`
      );
    }

    // 4. Play Store Run #2 (Deduplication verification)
    const psRun2Res = await fetch(`${baseUrl}/api/jobs/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'playstore',
        target: 'com.whatsapp',
        lang: 'id',
        country: 'id',
        minRating: 1,
        maxRating: 3,
        maxItems: 6,
      }),
    });
    assert.equal(psRun2Res.status, 202);
    const psRun2Json = (await psRun2Res.json()) as { jobId: number };
    const psSse2 = await waitForJobViaSse(baseUrl, psRun2Json.jobId);
    assert.equal(psSse2.terminalStatus.status, 'completed', 'Play Store Run #2 should complete');
    assert.ok(
      (psSse2.terminalStatus.duplicate_count ?? 0) > 0,
      'Play Store Run #2 should skip duplicates via onConflictDoNothing()'
    );
    console.log(
      `[smoke:phase2] PASS: Play Store scraped ${psSse1.terminalStatus.items_found} items + keyword search ${psSearchSse.terminalStatus.items_found} items, Run #2 skipped ${psSse2.terminalStatus.duplicate_count} duplicates`
    );

    // 5. Reddit Run #1 (attempt live first; if host IP gets HTTP 403 Blocked, verify via local 2-page JSON fixture server)
    const redditPayload = {
      source: 'reddit',
      subreddits: 'indonesia,androidapps,apps,saas',
      keywords: 'need an app, wish there was',
      sort: 'new',
      timeFilter: 'year',
      maxItems: 6,
    };

    const redditRun1Res = await fetch(`${baseUrl}/api/jobs/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(redditPayload),
    });
    assert.equal(redditRun1Res.status, 202, 'Expected 202 on Reddit job start');
    const redditRun1Json = (await redditRun1Res.json()) as { jobId: number };
    const redditSse1 = await waitForJobViaSse(baseUrl, redditRun1Json.jobId);

    if (redditSse1.terminalStatus.status === 'completed') {
      assert.ok(
        (redditSse1.terminalStatus.items_found ?? 0) > 0,
        'Reddit Run #1 should find at least 1 post'
      );

      const redditPostsRes = await fetch(`${baseUrl}/api/posts?source=reddit&limit=50`);
      const redditPostsJson = (await redditPostsRes.json()) as {
        data: Array<{ external_id: string; url: string; content: string; posted_at: string | null }>;
        total: number;
      };
      assert.ok(redditPostsJson.total > 0, 'Expected Reddit posts stored in SQLite');
      for (const post of redditPostsJson.data) {
        assert.ok(post.external_id.startsWith('t3_'), `Expected t3_ external_id, got ${post.external_id}`);
        assert.ok(post.url.startsWith('https://'), 'Expected valid Reddit URL');
        assert.ok(post.content.length > 0, 'Expected non-empty Reddit content');
        assert.ok(post.posted_at, 'Expected posted_at ISO timestamp');
      }

      // 6. Reddit Run #2 (Deduplication verification after 2s polite delay)
      await sleep(2000);
      const redditRun2Res = await fetch(`${baseUrl}/api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(redditPayload),
      });
      assert.equal(redditRun2Res.status, 202);
      const redditRun2Json = (await redditRun2Res.json()) as { jobId: number };
      const redditSse2 = await waitForJobViaSse(baseUrl, redditRun2Json.jobId);
      assert.equal(redditSse2.terminalStatus.status, 'completed', 'Reddit Run #2 should complete');
      assert.ok(
        (redditSse2.terminalStatus.duplicate_count ?? 0) > 0,
        'Reddit Run #2 should skip duplicates via onConflictDoNothing()'
      );
      console.log(
        `[smoke:phase2] PASS: Live Reddit scraped ${redditSse1.terminalStatus.items_found} items, Run #2 skipped ${redditSse2.terminalStatus.duplicate_count} duplicates`
      );
    } else if (/403|Network error/i.test(redditSse1.terminalStatus.error ?? '')) {
      const failedJobRes = await fetch(`${baseUrl}/api/jobs/${redditRun1Json.jobId}`);
      assert.equal(failedJobRes.status, 200);
      const failedJobJson = (await failedJobRes.json()) as {
        data: { status: string; finished_at: string | null };
      };
      assert.equal(failedJobJson.data.status, 'failed', 'Expected failed status recorded in scrape_jobs');
      assert.ok(failedJobJson.data.finished_at, 'Expected finished_at set on failed job');

      console.log(
        `[smoke:phase2] WARN: Live Reddit blocked on current IP (${redditSse1.terminalStatus.error}); running local 2-page Reddit JSON fixture verification...`
      );

      const requestTimes: number[] = [];
      const receivedUserAgents: string[] = [];
      const receivedUrls: string[] = [];

      const page1Fixture = {
        kind: 'Listing',
        data: {
          after: 't3_fixture_3',
          children: [
            {
              kind: 't3',
              data: {
                id: 'fixture_1',
                name: 't3_fixture_1',
                subreddit: 'indonesia',
                title: 'Ada aplikasi pencatat pengeluaran UMKM yang offline?',
                selftext: 'Butuh aplikasi yang ringan tanpa langganan mahal.',
                permalink: '/r/indonesia/comments/fixture_1/aplikasi_umkm/',
                score: 42,
                created_utc: 1766000100,
              },
            },
            {
              kind: 't3',
              data: {
                id: 'rem1',
                name: 't3_rem1',
                subreddit: 'indonesia',
                title: '[removed]',
                selftext: '[removed]',
                permalink: '/r/indonesia/comments/rem1/removed/',
                score: 0,
                created_utc: 1766000150,
              },
            },
            {
              kind: 't3',
              data: {
                id: 'fixture_2',
                name: 't3_fixture_2',
                subreddit: 'androidapps',
                title: 'Wish there was an app to track warranties locally',
                selftext: 'Every app forces cloud login and subscriptions.',
                permalink: '/r/androidapps/comments/fixture_2/track_warranties/',
                score: 88,
                created_utc: 1766000200,
              },
            },
            {
              kind: 't3',
              data: {
                id: 'fixture_3',
                name: 't3_fixture_3',
                subreddit: 'saas',
                title: 'Need an app for automated invoice reminders',
                selftext: 'Current tools are bloated for solo freelancers.',
                permalink: '/r/saas/comments/fixture_3/invoice_reminders/',
                score: 31,
                created_utc: 1766000300,
              },
            },
          ],
        },
      };

      const page2Fixture = {
        kind: 'Listing',
        data: {
          after: null,
          children: [
            {
              kind: 't3',
              data: {
                id: 'fixture_4',
                name: 't3_fixture_4',
                subreddit: 'apps',
                title: 'Why do habit trackers keep breaking sync?',
                selftext: 'Would pay once for a reliable offline-first tracker.',
                permalink: '/r/apps/comments/fixture_4/habit_trackers/',
                score: 19,
                created_utc: 1766000400,
              },
            },
            {
              kind: 't3',
              data: {
                id: 'fixture_5',
                name: 't3_fixture_5',
                subreddit: 'saas',
                title: 'Wish there was a simple changelog generator from git commits',
                selftext: 'Most SaaS changelog tools cost $49/mo.',
                permalink: '/r/saas/comments/fixture_5/changelog_gen/',
                score: 54,
                created_utc: 1766000500,
              },
            },
            {
              kind: 't3',
              data: {
                id: 'fixture_6',
                name: 't3_fixture_6',
                subreddit: 'indonesia',
                title: 'Aplikasi jadwal shift karyawan warung yang simpel?',
                selftext: 'Spreadsheet di HP terlalu ribet untuk pegawai.',
                permalink: '/r/indonesia/comments/fixture_6/jadwal_shift/',
                score: 27,
                created_utc: 1766000600,
              },
            },
          ],
        },
      };

      const mockRedditServer = http.createServer((req, res) => {
        const reqUrl = req.url ?? '/';
        requestTimes.push(Date.now());
        receivedUserAgents.push(String(req.headers['user-agent'] ?? ''));
        receivedUrls.push(reqUrl);

        const parsedUrl = new URL(reqUrl, 'http://127.0.0.1');
        const afterParam = parsedUrl.searchParams.get('after');
        const payload = afterParam === 't3_fixture_3' ? page2Fixture : page1Fixture;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });

      await new Promise<void>((resolve) => {
        mockRedditServer.listen(0, '127.0.0.1', () => resolve());
      });

      const mockAddr = mockRedditServer.address() as AddressInfo;
      process.env.REDDIT_BASE_URL = `http://127.0.0.1:${mockAddr.port}`;

      try {
        const fixtureRun1Res = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(redditPayload),
        });
        assert.equal(fixtureRun1Res.status, 202);
        const fixtureRun1Json = (await fixtureRun1Res.json()) as { jobId: number };
        const fixtureSse1 = await waitForJobViaSse(baseUrl, fixtureRun1Json.jobId);

        assert.equal(fixtureSse1.terminalStatus.status, 'completed', 'Reddit fixture Run #1 must complete');
        assert.equal(fixtureSse1.terminalStatus.items_found, 6, 'Expected 6 normalized Reddit posts across 2 pages');
        assert.equal(fixtureSse1.terminalStatus.inserted_count, 6, 'Expected 6 new rows inserted');
        assert.equal(fixtureSse1.terminalStatus.duplicate_count, 0, 'Expected 0 duplicates on Run #1');
        assert.ok(
          receivedUserAgents[0]?.includes('com.athena.painpoint'),
          `Expected custom User-Agent, got "${receivedUserAgents[0]}"`
        );
        assert.ok(
          receivedUrls[0]?.startsWith('/r/indonesia+androidapps+apps+saas/search.json'),
          `Unexpected Reddit search URL: ${receivedUrls[0]}`
        );
        assert.ok(receivedUrls[0]?.includes('restrict_sr=1'), 'Expected restrict_sr=1 in Reddit URL');
        assert.ok(receivedUrls[0]?.includes('raw_json=1'), 'Expected raw_json=1 in Reddit URL');
        assert.equal(requestTimes.length, 2, 'Expected 2 paginated Reddit requests');
        const elapsedMs = requestTimes[1] - requestTimes[0];
        assert.ok(
          elapsedMs >= 1950,
          `Expected >= 2000ms inter-page delay between Reddit page 1 and page 2, got ${elapsedMs}ms`
        );

        const redditPostsRes = await fetch(`${baseUrl}/api/posts?source=reddit&limit=50`);
        const redditPostsJson = (await redditPostsRes.json()) as {
          data: Array<{ external_id: string; url: string; content: string; posted_at: string | null }>;
          total: number;
        };
        assert.equal(redditPostsJson.total, 6, 'Expected 6 Reddit posts stored in SQLite');
        for (const post of redditPostsJson.data) {
          assert.ok(post.external_id.startsWith('t3_'), `Expected t3_ external_id, got ${post.external_id}`);
          assert.ok(post.url.startsWith('https://www.reddit.com/r/'), `Unexpected Reddit URL: ${post.url}`);
          assert.ok(post.content.startsWith('[r/'), `Expected [r/...] prefix in content`);
          assert.ok(post.posted_at, 'Expected posted_at ISO timestamp');
        }

        // Run #2 deduplication check (default skipExisting=true skips all 6 in-flight)
        const fixtureRun2Res = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(redditPayload),
        });
        assert.equal(fixtureRun2Res.status, 202);
        const fixtureRun2Json = (await fixtureRun2Res.json()) as { jobId: number };
        const fixtureSse2 = await waitForJobViaSse(baseUrl, fixtureRun2Json.jobId);
        assert.equal(fixtureSse2.terminalStatus.status, 'completed', 'Reddit fixture Run #2 must complete');
        assert.equal(
          fixtureSse2.terminalStatus.items_found,
          0,
          'Expected 0 new items collected when all 6 fixture posts already exist and skipExisting=true'
        );
        assert.equal(fixtureSse2.terminalStatus.inserted_count, 0, 'Expected 0 new rows on duplicate run');
        assert.equal(fixtureSse2.terminalStatus.duplicate_count, 6, 'Expected 6 duplicates skipped on Run #2');

        console.log(
          `[smoke:phase2] PASS: Reddit 2-page fixture scraped 6 items (page delay ${elapsedMs}ms, custom User-Agent), Run #2 skipped 6 duplicates`
        );
      } finally {
        delete process.env.REDDIT_BASE_URL;
        await new Promise<void>((resolve) => mockRedditServer.close(() => resolve()));
      }
    } else {
      assert.fail(`Reddit Run #1 failed unexpectedly: ${redditSse1.terminalStatus.error ?? 'unknown error'}`);
    }

    // 7. Reddit strict subreddit filter + modern HTML/ad exclusion + Playwright multi-subreddit E2E
    {
      const {
        buildModernRedditHtmlUrl,
        extractSubredditAndPostIdFromUrl,
        isAllowedRedditSubreddit,
        scrapeRedditViaPlaywright,
      } = await import('../scrapers/reddit.js');

      // 7a. Unit assertions on URL builder, permalink validator, and strict subreddit filter
      const modernUrl = buildModernRedditHtmlUrl({
        subreddits: ['indonesia', 'indotech'],
        searchQuery: 'aplikasi kasir',
        sort: 'new',
        timeFilter: 'year',
      });
      assert.ok(
        modernUrl.startsWith('https://www.reddit.com/r/indonesia/search/?'),
        `Expected single-subreddit modern URL, got: ${modernUrl}`
      );
      assert.ok(modernUrl.includes('type=posts'), `Expected type=posts in modern URL: ${modernUrl}`);
      assert.ok(!modernUrl.includes('indonesia+indotech'), `Modern URL must not combine +: ${modernUrl}`);

      assert.equal(
        extractSubredditAndPostIdFromUrl('/r/hexastack/'),
        null,
        'Community link /r/hexastack/ must be rejected'
      );
      assert.equal(
        extractSubredditAndPostIdFromUrl('https://www.reddit.com/user/advertiser/comments/ad123/promo/'),
        null,
        'User-profile ad link /user/.../comments/... must be rejected'
      );
      const validParsed = extractSubredditAndPostIdFromUrl(
        'https://www.reddit.com/r/Indonesia/comments/abc123/butuh_aplikasi/?utm_source=test'
      );
      assert.deepEqual(validParsed, { subreddit: 'Indonesia', postId: 'abc123' });

      assert.equal(
        isAllowedRedditSubreddit('hexastack', ['Indonesia', 'IndoTech']),
        false,
        'Foreign subreddit r/hexastack must be rejected'
      );
      assert.equal(
        isAllowedRedditSubreddit('indonesia', ['Indonesia', 'IndoTech']),
        true,
        'Case-insensitive match for r/indonesia must pass'
      );
      assert.equal(
        isAllowedRedditSubreddit('INDOTECH', ['Indonesia', 'IndoTech']),
        true,
        'Case-insensitive match for r/INDOTECH must pass'
      );
      assert.equal(
        isAllowedRedditSubreddit('', ['Indonesia']),
        false,
        'Empty subreddit must be rejected when target subreddits are specified'
      );

      // 7b. Real Chromium Playwright E2E test against local mock Reddit server
      let homeHits = 0;
      let combinedUrlHits = 0;
      let indoJsonSawCookie = false;
      let modernSearchSawTypePosts = false;
      let indoFinishTime = 0;
      let indotechStartTime = 0;

      const mockPwRedditServer = http.createServer((req, res) => {
        const reqUrl = req.url ?? '/';
        const parsed = new URL(reqUrl, 'http://127.0.0.1');

        if (parsed.pathname.includes('+')) {
          combinedUrlHits += 1;
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Combined multi-subreddit URL is forbidden in Playwright path');
          return;
        }

        // Warmup homepage (must be called exactly once per run)
        if (parsed.pathname === '/') {
          homeHits += 1;
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': 'reddit_mock_sess=1; Path=/',
          });
          res.end('<!doctype html><html><body><main><h1>Reddit Home</h1></main></body></html>');
          return;
        }

        // r/indonesia .json -> returns 403 to verify diagnostic log & HTML fallback
        if (parsed.pathname === '/r/indonesia/search.json') {
          const cookieHeader = String(req.headers.cookie ?? '');
          if (cookieHeader.includes('reddit_mock_sess=1')) {
            indoJsonSawCookie = true;
          }
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Forbidden', error: 403 }));
          return;
        }

        // old.reddit.com fallback for r/indonesia -> only ad + foreign subreddit (must collect 0)
        if (parsed.pathname === '/old/r/indonesia/search') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
<html>
  <body>
    <div class="search-result promoted">
      <a class="search-title" href="/r/indonesia/comments/oldad1/iklan_lama/">Iklan Old Reddit</a>
    </div>
    <div class="search-result">
      <a class="search-title" href="/r/hexastack/comments/oldhex1/foreign_old/">HexaStack Old Foreign</a>
      <a class="search-subreddit-link" href="/r/hexastack/">r/hexastack</a>
    </div>
  </body>
</html>`);
          return;
        }

        // www.reddit.com modern HTML fallback for r/indonesia (must include type=posts)
        if (parsed.pathname === '/r/indonesia/search/') {
          if (parsed.searchParams.get('type') === 'posts') {
            modernSearchSawTypePosts = true;
          }
          indoFinishTime = Date.now();
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
<html>
  <body style="min-height: 3600px">
    <header>
      <a href="/r/indonesia/comments/hdr999/header_link/">Header Link Must Be Ignored</a>
    </header>
    <nav>
      <a href="/r/indonesia/comments/nav999/nav_link/">Nav Link Must Be Ignored</a>
    </nav>
    <aside>
      <div data-testid="community-card">
        <a href="/r/hexastack/">r/hexastack</a>
        <p>15rb pemain bulanan</p>
      </div>
      <a href="/r/indonesia/comments/aside999/sidebar_post/">Sidebar Post Must Be Ignored</a>
    </aside>
    <main id="results-main">
      <shreddit-ad-post id="t3_ad1" permalink="/r/indonesia/comments/ad1/iklan_game/">
        <a slot="title" href="/r/indonesia/comments/ad1/iklan_game/">Main HexaStack Sekarang!</a>
        <div slot="text-body"><p>20rb pemain bulanan</p></div>
      </shreddit-ad-post>

      <shreddit-post id="t3_promo3" promoted="true" permalink="/r/indonesia/comments/promo3/ad_post/" post-title="Promoted Shreddit Post"></shreddit-post>

      <div data-testid="search-post-with-content-preview">
        <span>Dipromosikan</span>
        <a data-testid="post-title" href="/r/indonesia/comments/promo2/promo_app/">Aplikasi Promo Dipromosikan</a>
        <p>Diskon besar hari ini</p>
      </div>

      <div data-testid="search-community">
        <a href="/r/indonesia/">r/indonesia • 500rb anggota</a>
        <a href="/r/hexastack/">r/hexastack • 12rb pemain bulanan</a>
      </div>

      <div data-testid="search-post-with-content-preview">
        <a data-testid="post-title" href="/r/hexastack/comments/hex123/hexastack_game/">HexaStack 12rb pemain bulanan</a>
        <p>Game puzzle seru di subreddit asing</p>
      </div>

      <div data-testid="search-post-with-content-preview">
        <search-telemetry-tracker>
          <a data-testid="post-title" href="/r/indonesia/comments/indo101/aplikasi_umkm/">
            <span data-testid="post-title-text">Rekomendasi aplikasi catatan keuangan UMKM offline?</span>
          </a>
          <a href="/r/indonesia/comments/indo101/aplikasi_umkm/">
            <p data-testid="search-post-body">Aplikasi yang sekarang penuh iklan dan harus online terus.</p>
          </a>
          <faceplate-timeago ts="2026-12-19T05:00:00.000Z"></faceplate-timeago>
        </search-telemetry-tracker>
      </div>
    </main>
    <footer>
      <a href="/r/indonesia/comments/ftr999/footer_link/">Footer Link Must Be Ignored</a>
    </footer>
    <script>
      let injected = false;
      window.addEventListener('scroll', () => {
        if (injected || window.scrollY < 200) return;
        injected = true;
        const post = document.createElement('shreddit-post');
        post.setAttribute('id', 't3_indo102');
        post.setAttribute('permalink', '/r/indonesia/comments/indo102/pos_warung/');
        post.setAttribute('post-title', 'Butuh POS warung simpel tanpa langganan');
        post.setAttribute('subreddit-prefixed-name', 'r/indonesia');
        post.innerHTML = '<div slot="text-body"><p>Susah rekap stok harian di HP.</p></div>';
        document.getElementById('results-main').appendChild(post);
      });
    </script>
  </body>
</html>`);
          return;
        }

        // r/indotech .json -> returns 200 with 1 valid r/indotech post + 1 foreign r/hexastack post
        if (parsed.pathname === '/r/indotech/search.json') {
          indotechStartTime = Date.now();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              kind: 'Listing',
              data: {
                after: null,
                children: [
                  {
                    kind: 't3',
                    data: {
                      id: 'tech201',
                      name: 't3_tech201',
                      subreddit: 'indotech',
                      title: 'Tools monitoring home server ringan untuk Linux?',
                      selftext: 'Butuh dashboard lokal tanpa cloud.',
                      permalink: '/r/indotech/comments/tech201/monitoring_homeserver/',
                      score: 37,
                      created_utc: 1766100000,
                    },
                  },
                  {
                    kind: 't3',
                    data: {
                      id: 'hex999',
                      name: 't3_hex999',
                      subreddit: 'hexastack',
                      title: 'HexaStack foreign post leaked into listing',
                      selftext: 'Should be rejected by strict subreddit filter.',
                      permalink: '/r/hexastack/comments/hex999/foreign_leak/',
                      score: 99,
                      created_utc: 1766100100,
                    },
                  },
                ],
              },
            })
          );
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });

      await new Promise<void>((resolve) => {
        mockPwRedditServer.listen(0, '127.0.0.1', () => resolve());
      });
      const pwMockAddr = mockPwRedditServer.address() as AddressInfo;
      const pwMockBase = `http://127.0.0.1:${pwMockAddr.port}`;
      const pwLogs: string[] = [];

      try {
        const pwPosts = await scrapeRedditViaPlaywright({
          subreddits: ['indonesia', 'indotech'],
          searchQuery: 'aplikasi kasir',
          sort: 'new',
          timeFilter: 'year',
          pageLimit: 25,
          maxPages: 1,
          maxItems: 5,
          headless: true,
          baseUrl: pwMockBase,
          targetDesc: 'r/indonesia+indotech',
          log: (message) => {
            pwLogs.push(message);
          },
        });

        assert.ok(
          pwLogs.some((l) => l.includes('headless=true')),
          `Expected Playwright launch log to contain headless=true, got: ${pwLogs.join(' | ')}`
        );

        assert.equal(homeHits, 1, `Expected homepage warmup exactly once, got ${homeHits}`);
        assert.equal(combinedUrlHits, 0, `Expected 0 combined + URLs in Playwright, got ${combinedUrlHits}`);
        assert.equal(
          indoJsonSawCookie,
          true,
          'Expected same-origin fetch to send session cookie from homepage warmup'
        );
        assert.equal(
          modernSearchSawTypePosts,
          true,
          'Expected www.reddit.com search fallback to include type=posts'
        );
        const subDelayMs = indotechStartTime - indoFinishTime;
        assert.ok(
          subDelayMs >= 1500,
          `Expected >= 1500ms polite delay before switching to r/indotech, got ${subDelayMs}ms`
        );

        assert.ok(
          pwLogs.some((l) => l.includes('status=403') && l.includes('validJson=false')),
          `Expected diagnostic .json 403 log, got: ${pwLogs.join(' | ')}`
        );
        assert.ok(
          pwLogs.some((l) => l.includes('status=200') && l.includes('validJson=true') && l.includes('children=2')),
          `Expected diagnostic .json 200 children=2 log, got: ${pwLogs.join(' | ')}`
        );

        const actualIds = pwPosts.map((p) => p.external_id);
        assert.deepEqual(
          actualIds,
          ['t3_indo101', 't3_indo102', 't3_tech201'],
          `Expected only valid target-subreddit posts without ads/foreign subs, got: ${JSON.stringify(actualIds)}`
        );
        assert.ok(
          pwPosts.every((p) => !/hexastack|pemain bulanan|Dipromosikan|Header Link|Nav Link|Sidebar Post|Footer Link/i.test(p.content)),
          'Output must not contain any foreign subreddit, ad, or layout noise'
        );
        assert.ok(
          pwPosts[0].content.includes('penuh iklan'),
          'Genuine user complaint mentioning "iklan" in post body must be preserved'
        );

        console.log(
          `[smoke:phase2] PASS: Reddit Playwright per-subreddit split, same-origin .json diagnostics, type=posts + scroll, shreddit-ad-post/sidebar exclusion & strict subreddit filter verified (${pwPosts.length} valid posts, 0 ads/foreign subs)`
        );
      } finally {
        await new Promise<void>((resolve) => mockPwRedditServer.close(() => resolve()));
      }
    }

    // 7c. Smart Deduplication verification (partial-overlap quota preservation, early stop on sort=new, no early stop on sort=top, skipExisting=false fallback)
    {
      const { db, rawPosts } = await import('../db/index.js');
      const { DEFAULT_EARLY_STOP_DUPLICATES } = await import('../scrapers/types.js');

      const makePage = (startIdx: number, count: number, after: string | null) => ({
        kind: 'Listing',
        data: {
          after,
          children: Array.from({ length: count }, (_, idx) => {
            const num = startIdx + idx;
            const id = `sd_${String(num).padStart(2, '0')}`;
            return {
              kind: 't3',
              data: {
                id,
                name: `t3_${id}`,
                subreddit: 'indonesia',
                title: `Smart dedupe test post #${num}`,
                selftext: `Keluhan aplikasi kasir #${num} untuk uji smart deduplication.`,
                permalink: `/r/indonesia/comments/${id}/smart_dedupe_${num}/`,
                score: 100 - num,
                created_utc: 1766200000 - num * 60,
              },
            };
          }),
        },
      });

      const sdPages: Record<string, ReturnType<typeof makePage>> = {
        '': makePage(1, 15, 't3_sd_15'),
        t3_sd_15: makePage(16, 10, 't3_sd_25'),
        t3_sd_25: makePage(26, 10, null),
      };

      let sdPageRequests = 0;
      const mockSdServer = http.createServer((req, res) => {
        sdPageRequests += 1;
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        const afterParam = parsed.searchParams.get('after') ?? '';
        const payload = sdPages[afterParam] ?? makePage(1, 0, null);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });

      await new Promise<void>((resolve) => mockSdServer.listen(0, '127.0.0.1', () => resolve()));
      const sdAddr = mockSdServer.address() as AddressInfo;
      process.env.REDDIT_BASE_URL = `http://127.0.0.1:${sdAddr.port}`;

      try {
        // Seed first 5 posts (t3_sd_01..t3_sd_05) into SQLite
        db.insert(rawPosts)
          .values(
            Array.from({ length: 5 }, (_, idx) => {
              const num = idx + 1;
              const id = `sd_${String(num).padStart(2, '0')}`;
              return {
                source: 'reddit',
                external_id: `t3_${id}`,
                url: `https://www.reddit.com/r/indonesia/comments/${id}/smart_dedupe_${num}/`,
                content: `[r/indonesia] Smart dedupe test post #${num}`,
                rating_or_score: 100 - num,
                posted_at: new Date((1766200000 - num * 60) * 1000).toISOString(),
                is_analyzed: false,
              };
            })
          )
          .onConflictDoNothing()
          .run();

        // A. Partial overlap (skipExisting=true) + headless: boolean accepted by Zod validation on POST /api/jobs/run
        sdPageRequests = 0;
        const partialRes = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'reddit',
            subreddits: 'indonesia',
            keywords: 'kasir',
            sort: 'new',
            timeFilter: 'year',
            maxItems: 6,
            headless: false,
            skipExisting: true,
          }),
        });
        assert.equal(partialRes.status, 202);
        const partialJson = (await partialRes.json()) as { jobId: number };
        const partialSse = await waitForJobViaSse(baseUrl, partialJson.jobId);
        assert.equal(partialSse.terminalStatus.status, 'completed');
        assert.equal(partialSse.terminalStatus.items_found, 6, 'Expected 6 new posts filling maxItems quota');
        assert.equal(partialSse.terminalStatus.inserted_count, 6, 'Expected 6 new posts inserted');
        assert.equal(partialSse.terminalStatus.duplicate_count, 5, 'Expected 5 existing posts skipped in-flight');
        assert.equal(sdPageRequests, 1, 'Expected only 1 page request for partial overlap');

        // Seed t3_sd_12..t3_sd_15 so all 15 top posts on Page 1 (t3_sd_01..t3_sd_15) are in SQLite
        db.insert(rawPosts)
          .values(
            Array.from({ length: 4 }, (_, idx) => {
              const num = 12 + idx;
              const id = `sd_${String(num).padStart(2, '0')}`;
              return {
                source: 'reddit',
                external_id: `t3_${id}`,
                url: `https://www.reddit.com/r/indonesia/comments/${id}/smart_dedupe_${num}/`,
                content: `[r/indonesia] Smart dedupe test post #${num}`,
                rating_or_score: 100 - num,
                posted_at: new Date((1766200000 - num * 60) * 1000).toISOString(),
                is_analyzed: false,
              };
            })
          )
          .onConflictDoNothing()
          .run();

        // B. Early stop ON (skipExisting=true, earlyStopOnDuplicates=true) on sort='new'
        sdPageRequests = 0;
        const earlyRes = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'reddit',
            subreddits: 'indonesia',
            keywords: 'kasir',
            sort: 'new',
            timeFilter: 'year',
            maxItems: 5,
            skipExisting: true,
            earlyStopOnDuplicates: true,
          }),
        });
        assert.equal(earlyRes.status, 202);
        const earlyJson = (await earlyRes.json()) as { jobId: number };
        const earlySse = await waitForJobViaSse(baseUrl, earlyJson.jobId);
        assert.equal(earlySse.terminalStatus.status, 'completed');
        assert.equal(earlySse.terminalStatus.items_found, 0, 'Expected 0 new posts after early stop on page 1');
        assert.equal(earlySse.terminalStatus.inserted_count, 0);
        assert.equal(
          earlySse.terminalStatus.duplicate_count,
          DEFAULT_EARLY_STOP_DUPLICATES,
          `Expected ${DEFAULT_EARLY_STOP_DUPLICATES} duplicates counted before early stop`
        );
        assert.equal(earlySse.terminalStatus.stopped_early, true, 'Expected stopped_early=true when earlyStopOnDuplicates=true');
        assert.equal(sdPageRequests, 1, 'Early stop must halt on page 1 without fetching page 2 or 3');
        assert.ok(
          earlySse.logs.some((l) => /berhenti lebih awal/i.test(l.message ?? '')),
          'Expected SSE log to mention early stop'
        );

        // C. Default manual mode (skipExisting=true, earlyStopOnDuplicates=false / omitted) on sort='new':
        // Must skip all 15 duplicates on Page 1 and paginate to Page 2 to collect next 5 posts (t3_sd_16..20)
        sdPageRequests = 0;
        const nextPageRes = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'reddit',
            subreddits: 'indonesia',
            keywords: 'kasir',
            sort: 'new',
            timeFilter: 'year',
            maxItems: 5,
            skipExisting: true,
          }),
        });
        assert.equal(nextPageRes.status, 202);
        const nextPageJson = (await nextPageRes.json()) as { jobId: number };
        const nextPageSse = await waitForJobViaSse(baseUrl, nextPageJson.jobId);
        assert.equal(nextPageSse.terminalStatus.status, 'completed');
        assert.equal(nextPageSse.terminalStatus.items_found, 5, 'Expected 5 new posts from Page 2 when earlyStopOnDuplicates=false');
        assert.equal(nextPageSse.terminalStatus.inserted_count, 5, 'Expected 5 new posts inserted (t3_sd_16..20)');
        assert.equal(nextPageSse.terminalStatus.duplicate_count, 15, 'Expected all 15 Page 1 duplicates skipped');
        assert.equal(nextPageSse.terminalStatus.stopped_early, false, 'Expected stopped_early=false in manual dig mode');
        assert.equal(sdPageRequests, 2, 'Expected pagination to Page 2 past 15 duplicates');

        // D. Non-chronological sort='top' (even with earlyStopOnDuplicates=true) skips all 20 existing IDs without early stop and collects t3_sd_21..25
        sdPageRequests = 0;
        const topRes = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'reddit',
            subreddits: 'indonesia',
            keywords: 'kasir',
            sort: 'top',
            timeFilter: 'year',
            maxItems: 5,
            skipExisting: true,
            earlyStopOnDuplicates: true,
          }),
        });
        assert.equal(topRes.status, 202);
        const topJson = (await topRes.json()) as { jobId: number };
        const topSse = await waitForJobViaSse(baseUrl, topJson.jobId);
        assert.equal(topSse.terminalStatus.status, 'completed');
        assert.equal(topSse.terminalStatus.items_found, 5, 'Expected 5 new posts collected on sort=top without early stop');
        assert.equal(topSse.terminalStatus.inserted_count, 5);
        assert.equal(topSse.terminalStatus.duplicate_count, 20, 'Expected 20 existing posts skipped on sort=top');
        assert.equal(sdPageRequests, 2, 'Expected pagination to page 2 on sort=top to collect t3_sd_21..25');

        // E. skipExisting=false fallback still deduplicates via SQLite onConflictDoNothing()
        const legacyRes = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'reddit',
            subreddits: 'indonesia',
            keywords: 'kasir',
            sort: 'new',
            timeFilter: 'year',
            maxItems: 5,
            skipExisting: false,
          }),
        });
        assert.equal(legacyRes.status, 202);
        const legacyJson = (await legacyRes.json()) as { jobId: number };
        const legacySse = await waitForJobViaSse(baseUrl, legacyJson.jobId);
        assert.equal(legacySse.terminalStatus.status, 'completed');
        assert.equal(legacySse.terminalStatus.items_found, 5);
        assert.equal(legacySse.terminalStatus.inserted_count, 0);
        assert.equal(legacySse.terminalStatus.duplicate_count, 5);

        // F. Play Store deterministic multi-page pagination, sort mapping (NEWEST/HELPFULNESS/RATING), & sort-aware early stop
        {
          const { scrapePlayStore } = await import('../scrapers/playstore.js');
          let psMockCalls = 0;
          const receivedSorts: Array<number | undefined> = [];
          const mockGplay = {
            sort: { NEWEST: 2, HELPFULNESS: 1, RATING: 3 },
            app: async () => ({ appId: 'com.mock.kasir', title: 'Mock Kasir' }),
            search: async () => [{ appId: 'com.mock.kasir', title: 'Mock Kasir' }],
            reviews: async (opts: { sort?: number; nextPaginationToken?: string }) => {
              psMockCalls += 1;
              receivedSorts.push(opts.sort);
              if (!opts.nextPaginationToken) {
                return {
                  nextPaginationToken: 'tok_page_2',
                  data: Array.from({ length: 15 }, (_, idx) => ({
                    id: `ps_dup_${idx + 1}`,
                    score: 1,
                    title: `Old Review ${idx + 1}`,
                    text: `Keluhan lama #${idx + 1}`,
                    date: '2026-12-18T10:00:00.000Z',
                  })),
                };
              }
              return {
                nextPaginationToken: null,
                data: Array.from({ length: 6 }, (_, idx) => ({
                  id: `ps_new_${idx + 1}`,
                  score: 2,
                  title: `New Review ${idx + 1}`,
                  text: `Keluhan baru di halaman 2 #${idx + 1}`,
                  date: '2026-12-19T10:00:00.000Z',
                })),
              };
            },
          };

          const existingPsIds = new Set(Array.from({ length: 15 }, (_, idx) => `ps_dup_${idx + 1}`));
          const digStats = { skippedExisting: 0, stoppedEarly: false };
          psMockCalls = 0;
          receivedSorts.length = 0;
          const psDigResults = await scrapePlayStore({
            target: 'com.mock.kasir',
            mode: 'appId',
            maxItems: 5,
            existingIds: existingPsIds,
            earlyStopDuplicates: 0,
            dedupeStats: digStats,
            gplayClient: mockGplay,
          });
          assert.equal(psDigResults.length, 5, 'Play Store earlyStop=0 should collect 5 new reviews from page 2');
          assert.equal(digStats.skippedExisting, 15, 'Play Store earlyStop=0 should skip all 15 page 1 duplicates');
          assert.equal(digStats.stoppedEarly, false);
          assert.equal(psMockCalls, 2, 'Play Store earlyStop=0 should paginate to page 2 via nextPaginationToken');
          assert.deepEqual(
            receivedSorts,
            [2, 2],
            `Play Store default sort must pass gplay.sort.NEWEST (2), got ${JSON.stringify(receivedSorts)}`
          );

          const earlyStats = { skippedExisting: 0, stoppedEarly: false };
          psMockCalls = 0;
          receivedSorts.length = 0;
          const psEarlyResults = await scrapePlayStore({
            target: 'com.mock.kasir',
            mode: 'appId',
            sort: 'newest',
            maxItems: 5,
            existingIds: existingPsIds,
            earlyStopDuplicates: DEFAULT_EARLY_STOP_DUPLICATES,
            dedupeStats: earlyStats,
            gplayClient: mockGplay,
          });
          assert.equal(psEarlyResults.length, 0, 'Play Store sort=newest with earlyStop=12 should stop on page 1');
          assert.equal(earlyStats.skippedExisting, DEFAULT_EARLY_STOP_DUPLICATES);
          assert.equal(earlyStats.stoppedEarly, true);
          assert.equal(psMockCalls, 1, 'Play Store sort=newest with earlyStop=12 must not fetch page 2');
          assert.deepEqual(receivedSorts, [2], 'Play Store sort=newest must pass gplay.sort.NEWEST (2)');

          // Sort = 'helpfulness' -> sends HELPFULNESS (1), disables early stop even when earlyStopDuplicates=12, skips 15 duplicates, paginates to page 2
          const helpfulnessStats = { skippedExisting: 0, stoppedEarly: false };
          const helpfulnessLogs: string[] = [];
          psMockCalls = 0;
          receivedSorts.length = 0;
          const psHelpfulnessResults = await scrapePlayStore({
            target: 'com.mock.kasir',
            mode: 'appId',
            sort: 'helpfulness',
            maxItems: 5,
            existingIds: existingPsIds,
            earlyStopDuplicates: DEFAULT_EARLY_STOP_DUPLICATES,
            dedupeStats: helpfulnessStats,
            gplayClient: mockGplay,
            onLog: (msg) => helpfulnessLogs.push(msg),
          });
          assert.equal(
            psHelpfulnessResults.length,
            5,
            'Play Store sort=helpfulness must ignore earlyStop and collect 5 new reviews from page 2'
          );
          assert.equal(
            helpfulnessStats.skippedExisting,
            15,
            'Play Store sort=helpfulness must still skip all 15 existing IDs on page 1'
          );
          assert.equal(
            helpfulnessStats.stoppedEarly,
            false,
            'Play Store sort=helpfulness must NOT trigger early stop'
          );
          assert.equal(psMockCalls, 2, 'Play Store sort=helpfulness must paginate to page 2');
          assert.deepEqual(
            receivedSorts,
            [1, 1],
            `Play Store sort=helpfulness must pass gplay.sort.HELPFULNESS (1), got ${JSON.stringify(receivedSorts)}`
          );
          assert.ok(
            helpfulnessLogs.some((l) => /sort=helpfulness/i.test(l) && /diabaikan|non-kronologis/i.test(l)),
            `Expected log note when earlyStopDuplicates is ignored on sort=helpfulness, got: ${helpfulnessLogs.join(' | ')}`
          );

          // Sort = 'rating' -> sends RATING (3)
          psMockCalls = 0;
          receivedSorts.length = 0;
          const psRatingResults = await scrapePlayStore({
            target: 'com.mock.kasir',
            mode: 'appId',
            sort: 'rating',
            maxItems: 3,
            gplayClient: mockGplay,
          });
          assert.equal(psRatingResults.length, 3, 'Play Store sort=rating should collect 3 reviews');
          assert.deepEqual(
            receivedSorts,
            [3],
            `Play Store sort=rating must pass gplay.sort.RATING (3), got ${JSON.stringify(receivedSorts)}`
          );
        }

        // G. Reddit .rss, old.reddit.com, and www.reddit.com HTML scroll past 15 duplicates when earlyStopDuplicates=0
        {
          const { scrapeRedditViaPlaywright, scrapeRedditViaRss } = await import('../scrapers/reddit.js');
          const existing15 = new Set(Array.from({ length: 15 }, (_, idx) => `t3_dig${idx + 1}`));

          const mockDigServer = http.createServer((req, res) => {
            const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');

            if (parsed.pathname === '/') {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<!doctype html><html><body><main>Home</main></body></html>');
              return;
            }

            if (parsed.pathname === '/r/indonesia/search.rss') {
              const afterParam = parsed.searchParams.get('after');
              const entries =
                afterParam === 't3_dig15'
                  ? Array.from({ length: 4 }, (_, idx) => {
                      const n = idx + 1;
                      return `<entry>
  <id>t3_rssnew${n}</id>
  <title>RSS New Post #${n}</title>
  <link href="https://www.reddit.com/r/indonesia/comments/rssnew${n}/rss_new_${n}/" />
  <published>2026-12-19T10:00:00+00:00</published>
  <category term="indonesia" />
  <content type="html">&lt;!-- SC_OFF --&gt;&lt;p&gt;Body RSS baru #${n}&lt;/p&gt;&lt;!-- SC_ON --&gt;</content>
</entry>`;
                    }).join('\n')
                  : Array.from({ length: 15 }, (_, idx) => {
                      const n = idx + 1;
                      return `<entry>
  <id>t3_dig${n}</id>
  <title>RSS Old Post #${n}</title>
  <link href="https://www.reddit.com/r/indonesia/comments/dig${n}/rss_old_${n}/" />
  <published>2026-12-18T10:00:00+00:00</published>
  <category term="indonesia" />
  <content type="html">&lt;!-- SC_OFF --&gt;&lt;p&gt;Body RSS lama #${n}&lt;/p&gt;&lt;!-- SC_ON --&gt;</content>
</entry>`;
                    }).join('\n');

              res.writeHead(200, { 'Content-Type': 'application/atom+xml; charset=utf-8' });
              res.end(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`);
              return;
            }

            if (parsed.pathname.endsWith('/search.json')) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 403 }));
              return;
            }

            // Target 1 (old.reddit.com): page 1 has 15 existing items + next link; page 2 has 2 new items
            if (parsed.pathname === '/old/r/indonesia/search') {
              const page = parsed.searchParams.get('after') ? 2 : 1;
              if (page === 1) {
                const itemsHtml = Array.from({ length: 15 }, (_, idx) => {
                  const n = idx + 1;
                  return `<div class="search-result" data-fullname="t3_dig${n}">
  <a class="search-title" href="/r/indonesia/comments/dig${n}/old_dup_${n}/">Old Reddit Dup #${n}</a>
  <a class="search-subreddit-link" href="/r/indonesia/">r/indonesia</a>
</div>`;
                }).join('\n');
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><html><body>${itemsHtml}<span class="nextprev"><a rel="nofollow next" href="/old/r/indonesia/search?q=kasir&after=t3_dig15">next</a></span></body></html>`);
                return;
              }
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(`<!doctype html><html><body>
<div class="search-result" data-fullname="t3_oldnew1">
  <a class="search-title" href="/r/indonesia/comments/oldnew1/old_new_1/">Old Reddit New #1</a>
  <a class="search-subreddit-link" href="/r/indonesia/">r/indonesia</a>
</div>
<div class="search-result" data-fullname="t3_oldnew2">
  <a class="search-title" href="/r/indonesia/comments/oldnew2/old_new_2/">Old Reddit New #2</a>
  <a class="search-subreddit-link" href="/r/indonesia/">r/indonesia</a>
</div>
</body></html>`);
              return;
            }

            // Target 2 (www.reddit.com HTML scroll): old.reddit returns 403, modern HTML has 15 existing items on Round 0 + 2 new on Scroll 2
            if (parsed.pathname === '/old/r/indotech/search') {
              res.writeHead(403, { 'Content-Type': 'text/plain' });
              res.end('Forbidden');
              return;
            }

            if (parsed.pathname === '/r/indotech/search/') {
              const initialPosts = Array.from({ length: 15 }, (_, idx) => {
                const n = idx + 1;
                return `<shreddit-post id="t3_dig${n}" permalink="/r/indotech/comments/dig${n}/mod_dup_${n}/" post-title="Modern Dup #${n}" subreddit-prefixed-name="r/indotech"><div slot="text-body"><p>Duplikat modern #${n}</p></div></shreddit-post>`;
              }).join('\n');
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(`<!doctype html><html><body style="min-height: 4500px"><main id="feed">${initialPosts}</main>
<script>
  let scrollStep = 0;
  window.addEventListener('scroll', () => {
    if (window.scrollY < 400 || scrollStep >= 2) return;
    scrollStep += 1;
    const post = document.createElement('shreddit-post');
    post.setAttribute('id', 't3_modnew' + scrollStep);
    post.setAttribute('permalink', '/r/indotech/comments/modnew' + scrollStep + '/mod_new_' + scrollStep + '/');
    post.setAttribute('post-title', 'Modern New Post #' + scrollStep);
    post.setAttribute('subreddit-prefixed-name', 'r/indotech');
    post.innerHTML = '<div slot="text-body"><p>Post baru setelah scroll #' + scrollStep + '</p></div>';
    document.getElementById('feed').appendChild(post);
  });
</script></body></html>`);
              return;
            }

            res.writeHead(404);
            res.end('Not found');
          });

          await new Promise<void>((resolve) => mockDigServer.listen(0, '127.0.0.1', () => resolve()));
          const digAddr = mockDigServer.address() as AddressInfo;
          const digBase = `http://127.0.0.1:${digAddr.port}`;

          try {
            const rssStats = { skippedExisting: 0, stoppedEarly: false };
            const rssDigPosts = await scrapeRedditViaRss({
              subreddits: ['indonesia'],
              searchQuery: 'kasir',
              sort: 'new',
              timeFilter: 'year',
              pageLimit: 25,
              maxPages: 3,
              maxItems: 4,
              userAgent: 'athena-smoke-test',
              baseUrl: digBase,
              targetDesc: 'r/indonesia',
              existingIds: existing15,
              earlyStopDuplicates: 0,
              dedupeStats: rssStats,
              log: () => {},
            });
            assert.equal(rssDigPosts.length, 4, 'Reddit RSS earlyStop=0 should collect 4 new posts from page 2');
            assert.equal(rssStats.skippedExisting, 15, 'Reddit RSS earlyStop=0 should skip all 15 page 1 duplicates');
            assert.equal(rssStats.stoppedEarly, false);

            const pwDigStats = { skippedExisting: 0, stoppedEarly: false };
            const pwDigPosts = await scrapeRedditViaPlaywright({
              subreddits: ['indonesia', 'indotech'],
              searchQuery: 'kasir',
              sort: 'new',
              timeFilter: 'year',
              pageLimit: 25,
              maxPages: 3,
              maxItems: 4,
              baseUrl: digBase,
              targetDesc: 'r/indonesia+indotech',
              existingIds: existing15,
              earlyStopDuplicates: 0,
              dedupeStats: pwDigStats,
              log: () => {},
            });
            const pwDigIds = pwDigPosts.map((p) => p.external_id);
            assert.ok(pwDigIds.includes('t3_oldnew1') && pwDigIds.includes('t3_oldnew2'), `Expected old.reddit.com page 2 posts, got ${JSON.stringify(pwDigIds)}`);
            assert.ok(pwDigIds.includes('t3_modnew1'), `Expected www.reddit.com scrolled posts, got ${JSON.stringify(pwDigIds)}`);
            assert.ok(pwDigStats.skippedExisting >= 15, `Expected >= 15 skipped in Playwright dig test, got ${pwDigStats.skippedExisting}`);
            assert.equal(pwDigStats.stoppedEarly, false);
          } finally {
            await new Promise<void>((resolve) => mockDigServer.close(() => resolve()));
          }
        }

        console.log(
          '[smoke:phase2] PASS: Smart Deduplication verified (manual dig past 15 duplicates across Reddit .json/.rss/old/www & Play Store, earlyStopOnDuplicates=true early stop, sort=top no early stop, skipExisting=false DB dedupe)'
        );
      } finally {
        delete process.env.REDDIT_BASE_URL;
        await new Promise<void>((resolve) => mockSdServer.close(() => resolve()));
      }
    }

    // 8. Database-level uniqueness check & Global SSE check
    const dupRows = sqlite
      .prepare(
        `SELECT source, external_id, COUNT(*) AS cnt
         FROM raw_posts
         GROUP BY source, external_id
         HAVING cnt > 1`
      )
      .all();
    assert.equal(dupRows.length, 0, 'Found duplicate (source, external_id) rows in raw_posts');
    assert.ok(globalEventsReceived > 0, 'Expected live SSE events on /api/logs/stream');

    console.log(
      `[smoke:phase2] PASS: 0 duplicate rows in SQLite, ${globalEventsReceived} global SSE events received`
    );
  } finally {
    globalSseController.abort();
    await globalStreamPromise;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
    fs.rmSync(smokeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

run().catch((err) => {
  console.error('[smoke:phase2] FAILED:', err);
  process.exit(1);
});
