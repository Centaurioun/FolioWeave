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
  await expect(progress.getByRole('status')).toContainText('Tamamlandı');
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
