import { expect, test } from '@playwright/test';

const operatorModule = /\/(LocalPairingPage|NativeDiscoveryOperatorConsole)(?:\.tsx|-[\w-]+\.js)(?:\?|$)/;

test('first Tab reaches the workspace immediately and a failed section leaves navigation usable', async ({ page }) => {
  const operatorRequests: string[] = [];
  page.on('request', (request) => {
    if (operatorModule.test(request.url())) operatorRequests.push(request.url());
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/SettingsDetailView(?:\.tsx|-[\w-]+\.js)(?:\?|$)/, async (route) => {
    await pending;
    await route.abort();
  });

  const menu = page.getByRole('navigation', { name: 'Ana Çalışma Alanı Bölümleri' });
  try {
    await page.goto('/');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Ana içeriğe geç' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
    await menu.getByRole('button', { name: /Ayarlar/ }).click();
    await expect(page.getByText('Bölüm yükleniyor…')).toBeVisible();
    await expect(menu).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByRole('alert')).toContainText('Görünüm yüklenemedi');
  await expect(page.getByRole('button', { name: 'Sayfayı yeniden yükle' })).toBeVisible();
  await menu.getByRole('button', { name: /Kontrol Merkezi/ }).click();
  await expect(page.getByText('Görünüm yüklenemedi')).toHaveCount(0);
  expect(operatorRequests).toEqual([]);
});

for (const [path, moduleName, heading] of [
  ['/local-pairing', 'LocalPairingPage', 'FolioWeave yerel eşleştirme'],
  ['/native-discovery', 'NativeDiscoveryOperatorConsole', 'Stage 0 Discovery Operator Console'],
]) {
  test(`${path} loads only its own operator module and recovers from a failed import`, async ({ page }) => {
    const requested: string[] = [];
    await page.route(operatorModule, async (route) => {
      requested.push(route.request().url().match(operatorModule)![1]);
      if (requested.length === 1) await route.abort();
      else await route.continue();
    });
    await page.goto(path);
    await expect(page.getByRole('alert')).toContainText('Görünüm yüklenemedi');
    await page.getByRole('button', { name: 'Sayfayı yeniden yükle' }).click();
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    expect(requested).toEqual([moduleName, moduleName]);
  });
}
