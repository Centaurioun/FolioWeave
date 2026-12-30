import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';

const sectionsNavLabel = 'Ana Çalışma Alanı Bölümleri';

async function openSection(page: Page, name: RegExp) {
  await page.getByRole('navigation', { name: sectionsNavLabel }).getByRole('button', { name }).click();
}

async function uploadSyntheticFile(page: Page, file: { name: string; buffer: Buffer }) {
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer });
  await expect(page.getByRole('status')).toContainText(file.name);
}

async function createCandidateStagingProject(page: Page, projectName: string): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill(projectName);
  await page.getByLabel('Dergi / Yayın Adı *').fill('Synthetic Candidate Staging Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

  await uploadSyntheticFile(page, {
    name: 'candidate-staging-layout.idml',
    buffer: await buildSyntheticIdmlBuffer('threaded-story'),
  });
  await openSection(page, /Kontrol Merkezi/);
  await uploadSyntheticFile(page, {
    name: 'candidate-article-1.docx',
    buffer: await buildSyntheticDocxBuffer('plain-article'),
  });
  await uploadSyntheticFile(page, {
    name: 'candidate-article-2.docx',
    buffer: await buildSyntheticDocxBuffer('simple-article'),
  });
  await openSection(page, /Sayı Planlayıcı/);

  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();

  const sec1Id = await page.getByLabel('Bölüm kimliği sıra 1').locator('option').nth(1).getAttribute('value');
  const sec2Id = await page.getByLabel('Bölüm kimliği sıra 2').locator('option').nth(2).getAttribute('value');
  expect(sec1Id).toBeTruthy();
  expect(sec2Id).toBeTruthy();
  await page.getByLabel('Bölüm kimliği sıra 1').selectOption(sec1Id!);
  await page.getByLabel('Bölüm kimliği sıra 2').selectOption(sec2Id!);

  const storyBinding1 = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const firstStoryOptionValue = await storyBinding1.locator('option').nth(1).getAttribute('value');
  expect(firstStoryOptionValue).toBeTruthy();
  await storyBinding1.selectOption(firstStoryOptionValue!);
  await expect(storyBinding1).toHaveValue(firstStoryOptionValue!);
  return firstStoryOptionValue!;
}

function createPlanRequestCounter(page: Page) {
  let optimizeCount = 0;
  let patchCount = 0;
  const onRequest = (req: { url: () => string; method: () => string }) => {
    optimizeCount += Number(req.method() === 'POST' && req.url().includes('/issue-plans/optimize-preview'));
    patchCount += Number(req.method() === 'PATCH' && req.url().includes('/api/issue-plans/'));
  };
  page.on('request', onRequest);
  return {
    getOptimizeCount: () => optimizeCount,
    getPatchCount: () => patchCount,
    dispose: () => page.off('request', onRequest),
  };
}

async function triggerOptimizePreview(page: Page): Promise<Locator> {
  const responsePromise = page.waitForResponse(
    (res) => res.url().includes('/issue-plans/optimize-preview') && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Bütçe ve Yerleşim Önizle' }).click();
  expect((await responsePromise).status()).toBe(200);
  const previewRegion = page.locator('[aria-labelledby="optimization-preview-heading"]');
  await expect(previewRegion).toBeVisible();
  return previewRegion;
}

async function verifyCandidateSwitching(previewRegion: Locator, getOptimizeCount: () => number) {
  await expect(previewRegion).toContainText('heuristic-unmeasured');
  await expect(previewRegion).toContainText('nativeLayoutVerified: false');
  await expect(previewRegion).toContainText('humanApprovalRequired: true');

  const primaryCard = previewRegion.getByTestId('candidate-card-primary-balanced');
  const compactCard = previewRegion.getByTestId('candidate-card-compact-minimum-pages');
  await expect(primaryCard).toBeVisible();
  await expect(compactCard).toBeVisible();
  await expect(primaryCard).toHaveAttribute('aria-pressed', 'true');
  await expect(compactCard).toHaveAttribute('aria-pressed', 'false');

  const sectionSummary = previewRegion.getByTestId('preview-section-summary');
  await expect(sectionSummary).toBeVisible();
  await expect(sectionSummary).toContainText('Aday: primary-balanced');
  await expect(sectionSummary).toContainText('Sınırsız');

  const previewCountBeforeSwitch = getOptimizeCount();
  await compactCard.click();
  await expect(compactCard).toHaveAttribute('aria-pressed', 'true');
  await expect(primaryCard).toHaveAttribute('aria-pressed', 'false');
  await expect(sectionSummary).toContainText('Aday: compact-minimum-pages');
  expect(getOptimizeCount()).toBe(previewCountBeforeSwitch);
}

async function verifyStalenessGuard(page: Page, previewRegion: Locator) {
  const stageButton = previewRegion.getByRole('button', { name: 'Seçili Adayı Taslağa Aktar' });
  await expect(stageButton).toBeEnabled();
  await page.locator('#page-budget-input').fill('60');
  await expect(previewRegion.getByTestId('optimization-preview-stale-warning')).toBeVisible();
  await expect(stageButton).toBeDisabled();

  await page.locator('#page-budget-input').fill('64');
  await triggerOptimizePreview(page);
  await expect(previewRegion.getByTestId('optimization-preview-stale-warning')).toHaveCount(0);
  await expect(stageButton).toBeEnabled();
}

async function verifyStagedCandidateAndSave(
  page: Page,
  previewRegion: Locator,
  storyBindingValue: string,
  getPatchCount: () => number
) {
  const compactCard = previewRegion.getByTestId('candidate-card-compact-minimum-pages');
  const stageButton = previewRegion.getByRole('button', { name: 'Seçili Adayı Taslağa Aktar' });
  await compactCard.click();

  const patchCountBeforeStage = getPatchCount();
  await stageButton.click();
  expect(getPatchCount()).toBe(patchCountBeforeStage);

  const stagedBanner = page.getByTestId('staged-candidate-banner');
  await expect(stagedBanner).toBeVisible();
  await expect(stagedBanner).toContainText('compact-minimum-pages');
  await expect(stagedBanner).toContainText('Doğrula ve Kaydet');
  await expect(stagedBanner).toContainText('heuristic-unmeasured');
  await expect(stagedBanner).toContainText('nativeLayoutVerified: false');
  await expect(stagedBanner).toContainText('humanApprovalRequired: true');
  await expect(page.getByRole('button', { name: 'Taslağı bırak' })).toBeVisible();
  await expect(page.getByLabel('Hedef IDML öykü bağlantısı sıra 1')).toHaveValue(storyBindingValue);

  const savePromise = page.waitForResponse(
    (res) => res.url().includes('/api/issue-plans/') && res.request().method() === 'PATCH'
  );
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await savePromise).status()).toBe(200);
}

test('switches optimize-preview candidates without extra requests, enforces staleness, stages safely, and saves explicitly', async ({ page }) => {
  const projectName = `[Planner Candidate Staging E2E] ${Date.now()}`;
  const firstStoryOptionValue = await createCandidateStagingProject(page, projectName);
  const counter = createPlanRequestCounter(page);

  try {
    const previewRegion = await triggerOptimizePreview(page);
    await verifyCandidateSwitching(previewRegion, counter.getOptimizeCount);
    await verifyStalenessGuard(page, previewRegion);
    await verifyStagedCandidateAndSave(page, previewRegion, firstStoryOptionValue, counter.getPatchCount);
  } finally {
    counter.dispose();
  }
});
