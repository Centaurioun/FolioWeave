import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const syntheticProject = '[G2 SYNTHETIC TEST] Editorial E2E workspace';

test('reports completed structural jobs accessibly and keeps native proof unavailable', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /Dışa Aktarım/ }).click();
  await page.getByRole('button', { name: 'Yapısal Dry-Run Doğrulamasını Çalıştır' }).click();

  const progress = page.getByRole('region', { name: 'İş ilerlemesi ve kurtarma' }).last();
  await expect(progress).toBeVisible();
  await expect(progress.getByRole('status')).toHaveText(/^İş durumu: (?:Tamamlandı|Yapısal doğrulandı \(Yerel InDesign doğrulanmadı\))\.$/);
  await expect(progress).toContainText('Native InDesign doğrulanmış provası mevcut değil');
  await expect(progress).not.toContainText('native-app-verified');
});

test('flags uncertain job outcomes for operator reconciliation without retry or cancel controls', async ({ page }) => {
  await page.route('**/api/render-jobs', async (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      jobId: 'job-uncertain-synthetic',
      status: 'unknown-outcome',
      job: { jobId: 'job-uncertain-synthetic', state: 'unknown-outcome', jobVersion: 4 },
      artifacts: [],
      warnings: [],
    }),
  }));
  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /Dışa Aktarım/ }).click();
  await page.getByRole('button', { name: 'Yapısal Dry-Run Doğrulamasını Çalıştır' }).click();

  const progress = page.getByRole('region', { name: 'İş ilerlemesi ve kurtarma' }).filter({ has: page.getByText('İşin sonucu güvenle doğrulanamadı; operatör uzlaştırması gerekli.') });
  await expect(progress.getByRole('alert')).toContainText('operatör uzlaştırması gerekli');
  await expect(progress).toContainText('Otomatik yeniden deneme veya iptal kullanılamıyor');
  await expect(progress.getByRole('button', { name: /yeniden dene|iptal/i })).toHaveCount(0);
});

test('shows recovered job history after reload with read-only reconciliation guidance', async ({ page }) => {
  await page.route('**/api/render-jobs?*', async (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ jobs: [{
      jobId: 'job-recovered-e2e',
      state: 'reconciliation-required',
      jobVersion: 4,
      createdAt: '2026-10-26T09:00:00.000Z',
      updatedAt: '2026-10-26T09:00:02.000Z',
      failureCode: 'worker-outcome-uncertain',
      resultArtifactIds: [],
    }] }),
  }));
  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  const openExport = () => page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /Dışa Aktarım/ }).click();
  await openExport();
  const history = page.getByRole('region', { name: 'Kalıcı iş geçmişi' });
  const record = history.getByRole('article');
  await expect(record.getByRole('alert').filter({ hasText: 'operatör uzlaştırması gerekli' })).toBeVisible();
  await expect(record).toContainText('worker-outcome-uncertain');
  await expect(history).toContainText('İptal, otomatik yeniden deneme veya sonucu operatörce değiştirme desteklenmiyor');
  await expect(record.getByRole('button', { name: /yeniden dene|iptal|uzlaştır/i })).toHaveCount(0);

  const refresh = history.getByRole('button', { name: 'İş geçmişini yenile' });
  await refresh.focus();
  await expect(refresh).toBeFocused();
  const refreshRequest = page.waitForRequest((request) => request.url().includes('/api/render-jobs?projectId='));
  await page.keyboard.press('Space');
  await refreshRequest;

  await page.setViewportSize({ width: 375, height: 900 });
  const widths = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
  const accessibility = await new AxeBuilder({ page }).include('[aria-labelledby="job-history-heading"]').analyze();
  expect(accessibility.violations).toEqual([]);

  await page.reload();
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await openExport();
  await expect(page.getByRole('region', { name: 'Kalıcı iş geçmişi' }).getByRole('article').getByRole('alert').filter({ hasText: 'operatör uzlaştırması gerekli' })).toBeVisible();
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('isolates durable inspection results, errors, and loading state across A -> B and A -> B -> A project switches', async ({ page }) => {
  const suffix = Date.now();
  const projectAName = `[Inspection Isolation A] ${suffix}`;
  const projectBName = `[Inspection Isolation B] ${suffix}`;

  const rootHtml = await (await page.request.get('/')).text();
  const localApiToken = rootHtml.match(/<meta\s+name="folioweave-local-token"\s+content="([^"]+)"/i)?.[1] ?? '';
  expect(localApiToken.length).toBeGreaterThan(0);
  const apiHeaders = { 'X-FolioWeave-Local-Token': localApiToken };

  const createProjectWithIdml = async (name: string, fixtureKey: string) => {
    const createRes = await page.request.post('/api/projects', {
      headers: apiHeaders,
      data: { name, publicationTitle: 'Inspection Isolation Press' },
    });
    expect(createRes.ok()).toBeTruthy();
    const project = (await createRes.json()).project as { projectId: string; name: string };
    const fixtureRes = await page.request.post(`/api/projects/${project.projectId}/fixtures`, {
      headers: apiHeaders,
      data: { fixtureKey },
    });
    expect(fixtureRes.ok()).toBeTruthy();
    return project;
  };

  const projectA = await createProjectWithIdml(projectAName, 'two-stories.idml');
  const projectB = await createProjectWithIdml(projectBName, 'threaded-story.idml');

  const projectSelector = page.getByLabel('Aktif Yayın Projesi');
  const dryRunButton = page.getByRole('button', { name: 'Yapısal Dry-Run Doğrulamasını Çalıştır' });
  const uxpButton = page.getByRole('button', { name: 'InDesign Adaptör Durumunu Sorgula' });

  const makeInspectionPayload = (jobId: string, status = 'structurally-validated') => ({
    jobId,
    status,
    job: { jobId, state: status === 'structurally-validated' ? 'succeeded' : 'not-configured', jobVersion: 2 },
    artifacts: [],
    warnings: [],
  });

  await page.goto('/');
  await projectSelector.selectOption(projectA.projectId);
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /Dışa Aktarım/ }).click();
  await expect(dryRunButton).toBeEnabled();

  // 1. Delayed A success after switching to B: B's newer result must be preserved
  const firstACaptured = createDeferred<void>();
  const releaseFirstA = createDeferred<void>();
  let postCallCount = 0;

  await page.route('**/api/render-jobs', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const payload = route.request().postDataJSON() as { projectId: string; adapterId: string };
    postCallCount += 1;
    if (payload.projectId === projectA.projectId && postCallCount === 1) {
      firstACaptured.resolve();
      await releaseFirstA.promise;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeInspectionPayload('job-result-A')),
      });
      return;
    }
    if (payload.projectId === projectB.projectId) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeInspectionPayload('job-result-B')),
      });
      return;
    }
    await route.continue();
  });

  await dryRunButton.click();
  await firstACaptured.promise;

  // Switch to B while A's inspection response is held
  await projectSelector.selectOption(projectB.projectId);
  await expect(dryRunButton).toBeEnabled();
  await dryRunButton.click();
  await expect(page.getByText('job-result-B').first()).toBeVisible();

  // Release A's older response and confirm B's result is preserved
  const delayedAResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/render-jobs') && res.request().method() === 'POST'
  );
  releaseFirstA.resolve();
  await delayedAResponse;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  await expect(projectSelector).toHaveValue(projectB.projectId);
  await expect(page.getByText('job-result-B').first()).toBeVisible();
  await expect(page.getByText('job-result-A')).toHaveCount(0);
  await expect(dryRunButton).toBeEnabled();
  await page.unroute('**/api/render-jobs');

  // 2. Delayed A failure after switching to B (while B has an active inspection):
  // must not publish stale error or clear B's loading state
  await projectSelector.selectOption(projectA.projectId);
  await expect(page.getByText('job-result-B')).toHaveCount(0);
  await expect(uxpButton).toBeEnabled();

  const failACaptured = createDeferred<void>();
  const releaseFailA = createDeferred<void>();
  const pendingBCaptured = createDeferred<void>();
  const releasePendingB = createDeferred<void>();

  await page.route('**/api/render-jobs', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const payload = route.request().postDataJSON() as { projectId: string };
    if (payload.projectId === projectA.projectId) {
      failACaptured.resolve();
      await releaseFailA.promise;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'STALE_PROJECT_A_INSPECTION_FAILURE' }),
      });
      return;
    }
    if (payload.projectId === projectB.projectId) {
      pendingBCaptured.resolve();
      await releasePendingB.promise;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeInspectionPayload('job-result-B-after-fail', 'not-configured')),
      });
      return;
    }
    await route.continue();
  });

  await uxpButton.click();
  await failACaptured.promise;

  // Switch to B and start B's inspection (held in-flight)
  await projectSelector.selectOption(projectB.projectId);
  await expect(uxpButton).toBeEnabled();
  await uxpButton.click();
  await pendingBCaptured.promise;
  await expect(uxpButton).toBeDisabled();
  await expect(dryRunButton).toBeDisabled();

  // Release A's failure while B is still loading
  const delayedAFailResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/render-jobs') && res.request().method() === 'POST' && res.status() === 500
  );
  releaseFailA.resolve();
  await delayedAFailResponse;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  // No stale error in B, and B's loading state (disabled buttons) remains intact
  await expect(page.getByText('STALE_PROJECT_A_INSPECTION_FAILURE')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(uxpButton).toBeDisabled();
  await expect(dryRunButton).toBeDisabled();

  // Now complete B's inspection cleanly
  const bAfterFailResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/render-jobs') && res.request().method() === 'POST' && res.status() === 200
  );
  releasePendingB.resolve();
  await bAfterFailResponse;
  await expect(page.getByText('job-result-B-after-fail').first()).toBeVisible();
  await expect(uxpButton).toBeEnabled();
  await expect(dryRunButton).toBeEnabled();
  await page.unroute('**/api/render-jobs');

  // 3. A -> B -> A: first-session A completion must not overwrite current A session's newer result
  await projectSelector.selectOption(projectA.projectId);
  await expect(page.getByText('job-result-B-after-fail')).toHaveCount(0);
  await expect(dryRunButton).toBeEnabled();

  const abaFirstACaptured = createDeferred<void>();
  const releaseAbaFirstA = createDeferred<void>();
  let aSessionCall = 0;

  await page.route('**/api/render-jobs', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const payload = route.request().postDataJSON() as { projectId: string };
    if (payload.projectId === projectA.projectId) {
      aSessionCall += 1;
      if (aSessionCall === 1) {
        abaFirstACaptured.resolve();
        await releaseAbaFirstA.promise;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(makeInspectionPayload('job-result-A-session-1')),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeInspectionPayload('job-result-A-session-2')),
      });
      return;
    }
    await route.continue();
  });

  await dryRunButton.click();
  await abaFirstACaptured.promise;

  // Navigate A -> B -> A
  await projectSelector.selectOption(projectB.projectId);
  await expect(projectSelector).toHaveValue(projectB.projectId);
  await projectSelector.selectOption(projectA.projectId);
  await expect(projectSelector).toHaveValue(projectA.projectId);
  await expect(dryRunButton).toBeEnabled();

  // Complete second-session A inspection
  await dryRunButton.click();
  await expect(page.getByText('job-result-A-session-2').first()).toBeVisible();

  // Release obsolete first-session A completion
  const abaFirstResponse = page.waitForResponse(
    (res) => res.url().endsWith('/api/render-jobs') && res.request().method() === 'POST'
  );
  releaseAbaFirstA.resolve();
  await abaFirstResponse;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  await expect(projectSelector).toHaveValue(projectA.projectId);
  await expect(page.getByText('job-result-A-session-2').first()).toBeVisible();
  await expect(page.getByText('job-result-A-session-1')).toHaveCount(0);
  await page.unroute('**/api/render-jobs');
});
