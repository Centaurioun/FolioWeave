import { expect, test, type Page } from '@playwright/test';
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

test('StoryFlowReviewPanel handoff selects overflow-safe-idml-derived-v2, binds plan profile, and composes derivative IDML', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  const projectName = `[V2 OVERFLOW E2E] ${Date.now()}`;
  await page.getByLabel('Proje Çalışma Adı *').fill(projectName);
  await page.getByLabel('Dergi / Yayın Adı *').fill('V2 Overflow Synthetic Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

  // Upload pre-threaded multi-frame IDML and Turkish DOCX article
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

  // Bind article to active threaded story in Issue Planner
  await openSection(page, /Sayı Planlayıcı/);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  const binding = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const firstStoryValue = await binding.locator('option').nth(1).getAttribute('value');
  expect(firstStoryValue).toBeTruthy();
  await binding.selectOption(firstStoryValue!);
  await page.getByLabel('Bu makalenin bu etkin Story bağlantısını onaylıyorum.').check();
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  await expect(page.getByText(/Sayı planı doğrulandı ve v\d+ olarak kaydedildi/)).toBeVisible();

  // Navigate from Issue Planner to Layout Workspace via verified story route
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

  // Verify v2 profile is pre-selected from server catalog
  const profileSelect = page.locator('#composer-producer-profile');
  await expect(profileSelect).toBeVisible();
  await expect(profileSelect).toHaveValue('overflow-safe-idml-derived-v2');

  // Bind the selected profile to the active VersionedIssuePlan
  const bindButton = page.getByRole('button', { name: 'Profili sayı planına bağla' });
  await expect(bindButton).toBeVisible();
  await bindButton.click();
  await expect(bindButton).toBeHidden();

  // Map paragraph & character styles
  const styleMappings = page.getByLabel('Mevcut paragraf stili');
  const roleCount = await styleMappings.count();
  expect(roleCount).toBeGreaterThan(0);
  for (let index = 0; index < roleCount; index += 1) {
    const select = styleMappings.nth(index);
    const currentValue = await select.inputValue();
    if (!currentValue) {
      await select.selectOption({ index: 1 });
    }
  }
  const characterMappings = page.getByLabel('Mevcut karakter stili');
  for (let index = 0; index < await characterMappings.count(); index += 1) {
    const select = characterMappings.nth(index);
    const currentValue = await select.inputValue();
    if (!currentValue) {
      await select.selectOption({ index: 1 });
    }
  }

  // Capture screenshot of the overflow-safe-idml-derived-v2 workbench state for PR verification
  await profileSelect.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/overflow-composer-flow.png', fullPage: false });

  // Confirm operator digest and compose derivative IDML
  await page.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ }).check();
  await page.getByRole('button', { name: 'Tek makale taslağı oluştur' }).click();
  await expect(page.getByText('Native InDesign renderı: NOT TESTED.')).toBeVisible();
  const derivativeDownload = page.getByRole('link', { name: 'Tek IDML çıktısını indir' });
  await expect(derivativeDownload).toBeVisible();
});
