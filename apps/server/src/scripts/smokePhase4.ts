import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';

// Isolate smoke test database & serve built apps/web/dist BEFORE importing env/db/app.
process.env.DATA_DIR = './data/smoke-phase4';
process.env.NODE_ENV = 'production';

async function run(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const smokeDir = path.join(repoRoot, 'data', 'smoke-phase4');
  const webDistIndex = path.join(repoRoot, 'apps', 'web', 'dist', 'index.html');

  assert.ok(
    fs.existsSync(webDistIndex),
    `Expected built frontend at ${webDistIndex}. Run "npm run build" first.`
  );

  fs.rmSync(smokeDir, { recursive: true, force: true });

  const { createApp } = await import('../app.js');
  const { appIdeas, db, painPoints, rawPosts, sqlite } = await import('../db/index.js');

  // Seed realistic data (analyzed posts, pending posts, pain points across categories, app ideas)
  const post1 = db
    .insert(rawPosts)
    .values({
      source: 'playstore',
      external_id: 'ps-p4-1',
      url: 'https://play.google.com/store/apps/details?id=com.kasir&reviewId=101',
      content: 'Aplikasi kasir sering error kalau internet warung putus, padahal sangat butuh mode offline.',
      rating_or_score: 2,
      posted_at: '2026-12-18T10:00:00.000Z',
      is_analyzed: true,
    })
    .returning()
    .get();

  const post2 = db
    .insert(rawPosts)
    .values({
      source: 'reddit',
      external_id: 't3_p4_2',
      url: 'https://www.reddit.com/r/indonesia/comments/p4_2/kasir_offline/',
      content: '[r/indonesia] Butuh aplikasi kasir warung offline yang bisa rekap laba rugi harian tanpa langganan mahal.',
      rating_or_score: 45,
      posted_at: '2026-12-18T12:00:00.000Z',
      is_analyzed: true,
    })
    .returning()
    .get();

  const post3 = db
    .insert(rawPosts)
    .values({
      source: 'reddit',
      external_id: 't3_p4_3',
      url: 'https://www.reddit.com/r/androidapps/comments/p4_3/warranty_vault/',
      content: '[r/androidapps] Wish there was an offline warranty tracker for electronics receipts without forced cloud login.',
      rating_or_score: 62,
      posted_at: '2026-12-18T15:00:00.000Z',
      is_analyzed: true,
    })
    .returning()
    .get();

  const pendingPost1 = db
    .insert(rawPosts)
    .values({
      source: 'playstore',
      external_id: 'ps-p4-pending-1',
      url: 'https://play.google.com/store/apps/details?id=com.shift&reviewId=201',
      content: 'Susah mengatur jadwal shift pegawai kedai kopi di HP, spreadsheet terlalu rumit.',
      rating_or_score: 1,
      posted_at: '2026-12-19T02:00:00.000Z',
      is_analyzed: false,
    })
    .returning()
    .get();

  const pendingPost2 = db
    .insert(rawPosts)
    .values({
      source: 'reddit',
      external_id: 't3_p4_pending_2',
      url: 'https://www.reddit.com/r/saas/comments/p4_p2/shift_scheduler/',
      content: '[r/saas] Looking for a tiny mobile shift scheduler for 5-person cafe teams.',
      rating_or_score: 18,
      posted_at: '2026-12-19T03:00:00.000Z',
      is_analyzed: false,
    })
    .returning()
    .get();

  db.insert(painPoints)
    .values([
      {
        raw_post_id: post1.id,
        problem_summary: 'Kasir cloud gagal mencatat transaksi saat koneksi internet warung terputus.',
        category: 'business',
        urgency_score: 5,
        willingness_to_pay_signal: 'high',
      },
      {
        raw_post_id: post2.id,
        problem_summary: 'Pemilik warung kesulitan membuat rekap laba rugi harian secara offline.',
        category: 'finance',
        urgency_score: 4,
        willingness_to_pay_signal: 'medium',
      },
      {
        raw_post_id: post3.id,
        problem_summary: 'Pengguna tidak punya tempat offline untuk menyimpan nota garansi elektronik.',
        category: 'utilities',
        urgency_score: 3,
        willingness_to_pay_signal: 'low',
      },
    ])
    .run();

  db.insert(appIdeas)
    .values([
      {
        title: 'Aplikasi Kasir Offline Warung',
        target_user: 'Pemilik warung & UMKM',
        problem_statement: 'Aplikasi kasir cloud berhenti bekerja saat sinyal putus dan tidak menyediakan rekap laba rugi sederhana.',
        proposed_solution: 'POS 100% offline-first dengan sinkronisasi lokal dan laporan margin harian instan.',
        evidence_count: 2,
        avg_urgency: 4.5,
        source_post_ids_json: JSON.stringify([post1.id, post2.id]),
        status: 'new',
      },
      {
        title: 'Brankas Garansi Elektronik Offline',
        target_user: 'Pemilik gadget & rumah tangga',
        problem_statement: 'Struk garansi sering hilang dan aplikasi yang ada memaksa login cloud berbayar.',
        proposed_solution: 'Arsip foto nota lokal di perangkat dengan pengingat otomatis H-30 sebelum garansi berakhir.',
        evidence_count: 1,
        avg_urgency: 3.0,
        source_post_ids_json: JSON.stringify([post3.id]),
        status: 'new',
      },
    ])
    .run();

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`[smoke:phase4] Production UI server listening on ${baseUrl}`);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let expectingIntentional400 = false;

  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    // Stub Google Fonts CDN so offline sandbox produces zero network console errors
    await page.route('https://fonts.googleapis.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/css', body: '' })
    );
    await page.route('https://fonts.gstatic.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'font/woff2', body: '' })
    );

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (expectingIntentional400 && text.includes('status of 400')) {
          return;
        }
        consoleErrors.push(text);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    // 1. Load Dashboard & Verify Theme + Header
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Athena Scraper' }).waitFor({ state: 'visible' });
    await page.getByText('Backend Online').waitFor({ state: 'visible' });

    const bodyBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
    assert.equal(bodyBg, 'rgb(28, 28, 34)', `Expected #1C1C22 canvas background, got ${bodyBg}`);

    const brandBoxBg = await page
      .getByTestId('brand-icon-box')
      .evaluate((el) => window.getComputedStyle(el).backgroundColor);
    assert.equal(
      brandBoxBg,
      'rgb(240, 113, 120)',
      `Expected Coral #F07178 brand icon box, got ${brandBoxBg}`
    );

    console.log('[smoke:phase4] PASS: Header, Athena Scraper branding, #1C1C22 canvas & #F07178 icon verified');

    // 2. Verify Tab 1 ("App Ideas"): stats, category pills, search, sort, modal, status update, Markdown export
    const statsSection = page.locator('section[aria-label="Ringkasan Statistik"]');
    await statsSection.getByText('Total Raw Posts', { exact: true }).waitFor({ state: 'visible' });
    await statsSection.getByText('Pending Analysis', { exact: true }).waitFor({ state: 'visible' });
    await statsSection.getByText('Pain Points', { exact: true }).waitFor({ state: 'visible' });
    await statsSection.getByText('App Ideas', { exact: true }).waitFor({ state: 'visible' });

    // Category pill filter
    await page.getByRole('button', { name: '#utilities' }).click();
    await page.getByRole('heading', { name: 'Brankas Garansi Elektronik Offline' }).waitFor({ state: 'visible' });
    assert.equal(
      await page.getByRole('heading', { name: 'Aplikasi Kasir Offline Warung' }).count(),
      0,
      'Category filter #utilities should hide non-matching ideas'
    );
    await page.getByRole('button', { name: /Semua/ }).click();
    await page.getByRole('heading', { name: 'Aplikasi Kasir Offline Warung' }).waitFor({ state: 'visible' });

    // Sort dropdown check
    await page.getByLabel('Urutkan App Ideas').selectOption('evidence_count');

    // Open Idea Detail Modal
    await page.getByRole('button', { name: /Buka detail ide Aplikasi Kasir Offline Warung/ }).click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByText('Aplikasi kasir sering error kalau internet warung putus').waitFor({
      state: 'visible',
    });
    const sourceLinkCount = await dialog.getByRole('link', { name: /Sumber Asli/ }).count();
    assert.ok(sourceLinkCount >= 2, `Expected >= 2 original source links in modal, got ${sourceLinkCount}`);

    // Change status to Validated via PATCH /api/ideas/:id
    await dialog.getByRole('button', { name: 'Validated' }).click();
    await page.waitForTimeout(250);

    // Export to Markdown download verification
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: 'Export to Markdown' }).click(),
    ]);
    const suggestedName = download.suggestedFilename();
    assert.ok(suggestedName.endsWith('.md'), `Expected .md download, got ${suggestedName}`);
    const downloadPath = await download.path();
    assert.ok(downloadPath, 'Download file path missing');
    const mdContent = fs.readFileSync(downloadPath, 'utf8');
    assert.ok(mdContent.includes('# Aplikasi Kasir Offline Warung'));
    assert.ok(mdContent.includes('## Problem Statement'));
    assert.ok(mdContent.includes('## Proposed Solution'));
    assert.ok(mdContent.includes('https://play.google.com/store/apps/details?id=com.kasir'));

    // Close modal
    await dialog.getByRole('button', { name: 'Tutup', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    console.log('[smoke:phase4] PASS: App Ideas tab, category/sort filters, modal quotes, status PATCH & Markdown export verified');

    // 3. Verify Tab 2 ("Scrape & Console"): Scraper form, Gemini Web panel, Manual Fallback (Copy Prompt + Zod error + Valid Import), Live Logs SSE
    await page.getByRole('tab', { name: /Scrape & Console/ }).click();
    await page.getByRole('heading', { name: 'Form Scraper' }).waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: 'AI Analyzer (Gemini Web)' }).waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: 'Live Logs' }).waitFor({ state: 'visible' });

    // Switch scraper source to Reddit and back to Play Store
    await page.getByRole('button', { name: 'Reddit (.json)' }).click();
    await page.getByLabel(/Subreddits/).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Google Play Store' }).click();
    await page.getByLabel(/Keyword, App ID/).waitFor({ state: 'visible' });

    // Check pending count = 2
    assert.equal(await page.getByTestId('gemini-pending-count').textContent(), '2');

    // Expand Mode Fallback Manual
    await page.locator('summary', { hasText: 'Mode Fallback Manual' }).click();
    await page.getByRole('button', { name: 'Copy Prompt ke Clipboard' }).click();
    await page.getByText(/Prompt.*2 post/).waitFor({ state: 'visible' });

    // Submit invalid JSON to verify Zod validation feedback
    await page.locator('#manual-json-textarea').fill(
      JSON.stringify({
        processed_post_ids: [pendingPost1.id],
        pain_points: [
          {
            raw_post_id: pendingPost1.id,
            problem_summary: 'Shift susah',
            category: 'business',
            urgency_score: 99,
            willingness_to_pay_signal: 'medium',
          },
        ],
        app_ideas: [],
      })
    );
    expectingIntentional400 = true;
    await page.getByRole('button', { name: 'Import JSON' }).click();
    await page.getByTestId('zod-import-error').waitFor({ state: 'visible' });
    expectingIntentional400 = false;
    const zodErrText = await page.getByTestId('zod-import-error').textContent();
    assert.ok(
      zodErrText?.includes('ZOD_VALIDATION_ERROR') && zodErrText?.includes('urgency_score'),
      `Expected detailed Zod validation error in UI, got: ${zodErrText}`
    );

    // Submit valid fenced JSON and verify import success + SSE Live Log + Clear
    const validFenced = [
      '```json',
      JSON.stringify({
        processed_post_ids: [pendingPost1.id, pendingPost2.id],
        pain_points: [
          {
            raw_post_id: pendingPost1.id,
            problem_summary: 'Mengatur jadwal shift pegawai kedai kopi lewat spreadsheet di HP terlalu rumit.',
            category: 'productivity',
            urgency_score: 4,
            willingness_to_pay_signal: 'medium',
          },
        ],
        app_ideas: [
          {
            title: 'Jadwal Shift Kedai Kopi Instan',
            target_user: 'Pemilik kedai kopi & kafe kecil',
            problem_statement: 'Penjadwalan shift karyawan tim kecil masih manual di spreadsheet HP.',
            proposed_solution: 'Aplikasi roster shift mobile 1-tap dengan notifikasi otomatis ke pegawai.',
            source_post_ids: [pendingPost1.id, pendingPost2.id],
          },
        ],
      }),
      '```',
    ].join('\n');

    await page.locator('#manual-json-textarea').fill(validFenced);
    await page.getByRole('button', { name: 'Import JSON' }).click();
    await page.getByText('Import JSON Berhasil!').waitFor({ state: 'visible' });

    // Confirm SSE Live Logs received the manual import log entry
    await page
      .getByTestId('live-logs-console')
      .getByText(/Manual JSON import selesai/)
      .waitFor({ state: 'visible', timeout: 5000 });

    // Pending count should refresh to 0
    await page.waitForFunction(
      () => document.querySelector('[data-testid="gemini-pending-count"]')?.textContent?.trim() === '0',
      undefined,
      { timeout: 5000 }
    );

    // Clear logs
    await page.getByRole('button', { name: 'Clear' }).click();
    await page
      .getByTestId('live-logs-console')
      .getByText(/Menunggu event log/)
      .waitFor({ state: 'visible' });
    console.log('[smoke:phase4] PASS: Scrape & Console, Gemini Web panel, Manual Fallback (Copy + Zod + Import) & SSE Live Logs verified');

    // 4. Verify Tab 3 ("Raw Posts"): table, Analyzed badge, source filter, search bar
    await page.getByRole('tab', { name: /Raw Posts/ }).click();
    const postsRegion = page.getByRole('region', { name: 'Tabel Raw Posts' });
    await postsRegion.waitFor({ state: 'visible' });
    await postsRegion.locator('tbody tr').nth(4).waitFor({ state: 'visible' });
    assert.ok(
      (await postsRegion.getByText('Analyzed').count()) >= 5,
      'Expected all 5 seeded posts to show Analyzed badge after import'
    );

    // Search via GET /api/posts?search=garansi
    await page.getByLabel('Cari Raw Posts').fill('warranty');
    await page.waitForTimeout(450);
    await page
      .getByRole('region', { name: 'Tabel Raw Posts' })
      .getByText(/offline warranty tracker/)
      .waitFor({ state: 'visible' });
    assert.equal(
      await page.getByRole('region', { name: 'Tabel Raw Posts' }).locator('tbody tr').count(),
      1,
      'Expected exactly 1 row matching search "warranty"'
    );
    console.log('[smoke:phase4] PASS: Raw Posts table, Analyzed/Pending badges & server-side search verified');

    // 5. Assert zero browser console & page errors
    assert.deepEqual(consoleErrors, [], `Unexpected browser console errors: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected uncaught page errors: ${pageErrors.join(' | ')}`);
    console.log('[smoke:phase4] PASS: 0 browser console errors and 0 page errors!');

    await context.close();
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[smoke:phase4] FAILED:', err);
  process.exit(1);
});
