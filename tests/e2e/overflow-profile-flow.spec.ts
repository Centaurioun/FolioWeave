import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';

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

async function selectFirstOptionIfEmpty(select: Locator) {
  if (await select.inputValue()) return;
  await select.selectOption({ index: 1 });
}

async function mapAllUnassignedSelects(locator: Locator, requireAtLeastOne: boolean) {
  const count = await locator.count();
  if (requireAtLeastOne) {
    expect(count).toBeGreaterThan(0);
  }
  for (let index = 0; index < count; index += 1) {
    await selectFirstOptionIfEmpty(locator.nth(index));
  }
}

async function createProjectAndUploadFixturePair(page: Page) {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  const projectName = `[V2 OVERFLOW E2E] ${Date.now()}`;
  await page.getByLabel('Proje Çalışma Adı *').fill(projectName);
  await page.getByLabel('Dergi / Yayın Adı *').fill('V2 Overflow Synthetic Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

  await chooseSyntheticFile(page, {
    name: 'v2-threaded-layout.idml',
    buffer: await buildSyntheticIdmlBuffer('threaded-story'),
  });
  await expect(page.getByRole('status')).toContainText('v2-threaded-layout.idml');

  await openSection(page, /Kontrol Merkezi/);
  await chooseSyntheticFile(page, {
    name: 'v2-turkish-article.docx',
    buffer: await buildSyntheticDocxBuffer('plain-article'),
  });
  await expect(page.getByRole('status')).toContainText('v2-turkish-article.docx');
}

async function bindStoryAndHandoffToOverflowComposer(page: Page) {
  await openSection(page, /Sayı Planlayıcı/);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  const binding = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const firstStoryValue = await binding.locator('option').nth(1).getAttribute('value');
  expect(firstStoryValue).toBeTruthy();
  await binding.selectOption(firstStoryValue!);
  await page.getByLabel('Bu makalenin bu etkin Story bağlantısını onaylıyorum.').check();
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  await expect(page.getByText(/Sayı planı doğrulandı ve v\d+ olarak kaydedildi/)).toBeVisible();

  const storyFlowRoute = page.getByRole('button', { name: /Story hedefini mizanpajda incele/ }).first();
  await expect(storyFlowRoute).toBeVisible();
  await expect(storyFlowRoute).toBeEnabled();
  await storyFlowRoute.click();

  const storyFlow = page.getByRole('region', { name: 'Öykü Akışı' });
  await expect(storyFlow).toBeVisible();
  const handoffButton = storyFlow.getByRole('button', { name: 'Taşma oluşturucuya aktar' });
  await expect(handoffButton).toBeVisible();
  await expect(handoffButton).toBeEnabled();
  await handoffButton.click();
}

test('StoryFlowReviewPanel handoff selects overflow-safe-idml-derived-v2, binds plan profile, and composes derivative IDML', async ({ page }) => {
  await createProjectAndUploadFixturePair(page);
  await bindStoryAndHandoffToOverflowComposer(page);

  const profileSelect = page.locator('#composer-producer-profile');
  await expect(profileSelect).toBeVisible();
  await expect(profileSelect).toHaveValue('overflow-safe-idml-derived-v2');

  const bindButton = page.getByRole('button', { name: 'Profili sayı planına bağla' });
  await expect(bindButton).toBeVisible();
  await bindButton.click();
  await expect(bindButton).toBeHidden();

  await mapAllUnassignedSelects(page.getByLabel('Mevcut paragraf stili'), true);
  await mapAllUnassignedSelects(page.getByLabel('Mevcut karakter stili'), false);

  await profileSelect.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/overflow-composer-flow.png', fullPage: false });

  await page.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ }).check();
  await page.getByRole('button', { name: 'Tek makale taslağı oluştur' }).click();
  await expect(page.getByText('Native InDesign renderı: NOT TESTED.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tek IDML çıktısını indir' })).toBeVisible();
});
