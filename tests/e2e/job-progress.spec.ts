import { expect, test } from '@playwright/test';

const syntheticProject = '[G2 SYNTHETIC TEST] Editorial E2E workspace';

test('reports completed structural jobs accessibly and keeps native proof unavailable', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Aktif Yayın Projesi').selectOption({ label: syntheticProject });
  await page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' }).getByRole('button', { name: /Dışa Aktarım/ }).click();
  await page.getByRole('button', { name: 'Yapısal Dry-Run Doğrulamasını Çalıştır' }).click();

  const progress = page.getByRole('region', { name: 'İş ilerlemesi ve kurtarma' });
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

  const progress = page.getByRole('region', { name: 'İş ilerlemesi ve kurtarma' });
  await expect(progress.getByRole('alert')).toContainText('operatör uzlaştırması gerekli');
  await expect(progress).toContainText('Otomatik yeniden deneme veya iptal kullanılamıyor');
  await expect(progress.getByRole('button', { name: /yeniden dene|iptal/i })).toHaveCount(0);
});
