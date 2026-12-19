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

        // Run #2 deduplication check
        const fixtureRun2Res = await fetch(`${baseUrl}/api/jobs/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(redditPayload),
        });
        assert.equal(fixtureRun2Res.status, 202);
        const fixtureRun2Json = (await fixtureRun2Res.json()) as { jobId: number };
        const fixtureSse2 = await waitForJobViaSse(baseUrl, fixtureRun2Json.jobId);
        assert.equal(fixtureSse2.terminalStatus.status, 'completed', 'Reddit fixture Run #2 must complete');
        assert.equal(fixtureSse2.terminalStatus.items_found, 6);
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

    // 7. Database-level uniqueness check & Global SSE check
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
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[smoke:phase2] FAILED:', err);
  process.exit(1);
});
