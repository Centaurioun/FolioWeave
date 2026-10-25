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
  await expect(progress).toContainText('native-app-verified');
  await expect(progress).toContainText('mevcut değil');
});
