import { expect, test, type Page } from '@playwright/test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';

const projectSelect = 'Aktif Yayın Projesi';
const sections = 'Ana Çalışma Alanı Bölümleri';

async function openSection(page: Page, name: RegExp) {
  await page.getByRole('navigation', { name: sections }).getByRole('button', { name }).click();
}

async function chooseSyntheticFile(page: Page, file: { name: string; buffer: Buffer }) {
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer });
}

async function createUploadProject(page: Page, name: string) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill(name);
  await page.getByLabel('Dergi / Yayın Adı *').fill('G Synthetic Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

test('synthetic browser file-picker upload reaches IDML inspection and DOCX library, then recovers from a rejected file', async ({ page }) => {
  await createUploadProject(page, '[G SYNTHETIC TEST] Browser file-picker upload');

  await chooseSyntheticFile(page, {
    name: 'G-synthetic-upload.idml',
    buffer: await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
  });
  await expect(page.getByRole('status')).toContainText('G-synthetic-upload.idml');
  await openSection(page, /Dergi Arşivi/);
  await expect(page.getByRole('button', { name: /G-synthetic-upload\.idml/ })).toBeVisible();
  await page.getByRole('button', { name: /G-synthetic-upload\.idml/ }).click();
  await expect(page.getByRole('region', { name: 'Yaklaşık IDML yapısal önizlemesi' })).toBeVisible();
  await expect(page.getByText(/aktif öykü \/ 1 yetim öykü/)).toBeVisible();

  await openSection(page, /Kontrol Merkezi/);
  await chooseSyntheticFile(page, {
    name: 'G-synthetic-article.docx',
    buffer: await buildSyntheticDocxBuffer('simple-article'),
  });
  await expect(page.getByRole('status')).toContainText('G-synthetic-article.docx');
  await openSection(page, /İçerik Kütüphanesi/);
  await expect(page.getByText(/G-synthetic-article\.docx/)).toBeVisible();

  await openSection(page, /Sayı Planlayıcı/);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  const binding = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const bindingValue = await binding.locator('option').evaluateAll((options) => options.find((option) => /Story u310/.test(option.textContent ?? ''))?.getAttribute('value'));
  expect(bindingValue).toBeTruthy();
  await binding.selectOption(bindingValue!);
  await page.getByLabel('Bu makalenin bu etkin Story bağlantısını onaylıyorum.').check();
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  await expect(page.getByText(/Sayı planı doğrulandı ve v\d+ olarak kaydedildi/)).toBeVisible();

  await openSection(page, /Mizanpaj Çalışma Alanı/);
  const composerRegion = page.getByRole('region', { name: 'Düzenlenebilir sayı oluşturucu' });
  await composerRegion.getByRole('button', { name: 'Tek makale' }).click();
  const storySelect = composerRegion.locator('select[id^="matrix-story-"]').first();
  await expect(storySelect).toHaveValue('u310');
  const defaultParaSelects = composerRegion.locator('select[id^="issue-default-para-"]');
  const defaultParaCount = await defaultParaSelects.count();
  expect(defaultParaCount).toBeGreaterThan(0);
  for (let index = 0; index < defaultParaCount; index += 1) {
    await defaultParaSelects.nth(index).selectOption({ index: 1 });
  }
  const defaultCharSelects = composerRegion.locator('select[id^="issue-default-char-"]');
  for (let index = 0; index < await defaultCharSelects.count(); index += 1) {
    await defaultCharSelects.nth(index).selectOption({ index: 1 });
  }
  await composerRegion.getByRole('button', { name: 'Seçili makalelere uygula' }).click();
  await composerRegion.locator('#composer-confirm-checkbox').check();
  await composerRegion.getByRole('button', { name: 'Tek makale taslağı oluştur' }).click();
  await expect(page.getByText('Native InDesign renderı: NOT TESTED.')).toBeVisible();
  const derivativeDownload = page.getByRole('link', { name: 'Tek IDML çıktısını indir' });
  await expect(derivativeDownload).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await derivativeDownload.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.idml$/);
  expect(await download.failure()).toBeNull();

  await openSection(page, /Kontrol Merkezi/);
  await chooseSyntheticFile(page, { name: 'G-synthetic-invalid.idml', buffer: Buffer.from('invalid synthetic archive') });
  await expect(page.getByRole('alert')).toContainText('Dosya Reddedildi');
  await openSection(page, /Dergi Arşivi/);
  await expect(page.getByRole('button', { name: /G-synthetic-upload\.idml/ })).toBeVisible();
  const rejectedFile = page.getByRole('button', { name: /G-synthetic-invalid\.idml/ });
  await expect(rejectedFile).toBeVisible();
  await rejectedFile.click();
  await expect(page.getByRole('heading', { name: 'Yapısal IDML Raporu Mevcut Değil (rejected)' })).toBeVisible();
});
