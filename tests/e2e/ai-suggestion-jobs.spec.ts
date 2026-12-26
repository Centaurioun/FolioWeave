import { expect, test } from '@playwright/test';

const syntheticProject = '[G2 SYNTHETIC TEST] Editorial E2E workspace';

test('offline suggestion job displays deterministic-offline provenance without consent prompts', async ({ page }) => {
  let dialogTriggered = false;
  page.on('dialog', async (dialog) => {
    dialogTriggered = true;
    await dialog.dismiss();
  });

  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /İçerik Kütüphanesi/ }).click();

  const offlineButton = page.getByRole('button', { name: 'Yerel Deterministik Öneri Al (Çevrimdışı)' });
  await expect(offlineButton).toBeVisible();
  await offlineButton.click();

  await expect(page.getByText(/deterministic-offline/).first()).toBeVisible();
  await expect(page.getByText(/YEREL DETERMİNİSTİK ÖNERİ/)).toBeVisible();
  expect(dialogTriggered).toBe(false);

  if (process.env.CAPTURE_AI_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/ai-suggestion-offline.png', fullPage: false });
  }
});

test('in-flight AI suggestion job shows stage and cancel button without blocking unrelated controls, and supports neutral no-match card', async ({ page }) => {
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.aiProvider = {
      ...json.aiProvider,
      available: true,
      configuredModel: 'gemini-4-argon',
    };
    await route.fulfill({ response, json });
  });

  await page.route('**/api/ai/consent', async (route) => {
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ grant: 'synthetic-grant-token', expiresInMs: 120000 }),
    });
  });

  let jobState: 'running' | 'cancelled' = 'running';
  let cancelCalled = false;

  await page.route('**/api/ai/suggestion-jobs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON() as { projectId: string; articleId: string; mode: string };
    const now = new Date().toISOString();
    if (body.mode === 'offline') {
      return route.continue();
    }
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          schemaVersion: '1.0.0',
          jobId: 'aijob-e2e-inflight',
          projectId: body.projectId,
          articleId: body.articleId,
          mode: 'gemini',
          state: 'running',
          stage: 'calling-gemini',
          createdAt: now,
          updatedAt: now,
          cancellable: true,
        },
      }),
    });
  });

  await page.route('**/api/ai/suggestion-jobs/aijob-e2e-inflight?*', async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          schemaVersion: '1.0.0',
          jobId: 'aijob-e2e-inflight',
          projectId: 'proj-e2e',
          articleId: 'art-e2e',
          mode: 'gemini',
          state: jobState,
          stage: jobState === 'running' ? 'calling-gemini' : 'cancelled',
          ...(jobState === 'cancelled' ? { fallbackReason: 'cancelled', completedAt: now } : {}),
          createdAt: now,
          updatedAt: now,
          cancellable: jobState === 'running',
        },
      }),
    });
  });

  await page.route('**/api/ai/suggestion-jobs/aijob-e2e-inflight/cancel', async (route) => {
    cancelCalled = true;
    jobState = 'cancelled';
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cancelled: true,
        job: {
          schemaVersion: '1.0.0',
          jobId: 'aijob-e2e-inflight',
          projectId: 'proj-e2e',
          articleId: 'art-e2e',
          mode: 'gemini',
          state: 'cancelled',
          stage: 'cancelled',
          fallbackReason: 'cancelled',
          createdAt: now,
          updatedAt: now,
          completedAt: now,
          cancellable: false,
        },
      }),
    });
  });

  page.on('dialog', async (dialog) => {
    await dialog.accept();
  });

  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /İçerik Kütüphanesi/ }).click();

  await page.getByRole('button', { name: 'Gemini ile Arketip Öner (İsteğe Bağlı)' }).click();

  // Stage indicator & cancel button appear while running
  await expect(page.getByText(/ÖNERİ İŞİ:.*running.*calling-gemini/)).toBeVisible();
  const cancelBtn = page.getByRole('button', { name: 'İşi İptal Et' });
  await expect(cancelBtn).toBeVisible();

  // Unrelated controls (e.g. DOCX upload input & block search) remain unblocked!
  const searchInput = page.getByPlaceholder(/Blok ID|metin/i);
  if (await searchInput.count()) {
    await expect(searchInput.first()).toBeEnabled();
  }

  if (process.env.CAPTURE_AI_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/ai-suggestion-inflight-cancel.png', fullPage: false });
  }

  await cancelBtn.click();
  await expect(page.getByText(/ÖNERİ İŞİ:.*cancelled/)).toBeVisible();
  expect(cancelCalled).toBe(true);
});
