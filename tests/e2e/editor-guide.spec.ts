import { expect, test } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';

test('editor recovers a failed project list without repeating a write', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && req.url().includes('/api/projects')) writes.push(req.method());
  });
  await page.route('**/api/projects', route => route.fulfill({ status: 503, json: { error: 'Test interruption' } }), { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Yayınları yeniden yükle' }).click();
  await expect(page.getByRole('heading', { name: /Mizan & Bellek/ })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('editor reaches the folder by keyboard, reviews duplicates and continues to planning', async ({ page }) => {
  const folder = await mkdtemp(join(tmpdir(), 'fw-editor-guide-'));
  try {
    const article = await buildSyntheticDocxBuffer('plain-article');
    await writeFile(join(folder, 'sayi.docx'), article);
    await writeFile(join(folder, 'kopya.docx'), article);
    await writeFile(join(folder, 'gecmis.idml'), await buildSyntheticIdmlBuffer('two-stories-with-orphan'));
    await page.goto('/');
    await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
    const name = '[P40 Synthetic] Klasörden sayıya';
    await expect(page.getByLabel('Proje Çalışma Adı *')).toBeFocused();
    await page.getByLabel('Proje Çalışma Adı *').fill(name);
    await page.getByLabel('Dergi / Yayın Adı *').fill('Sentetik Dergi');
    await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    const guide = page.getByRole('region', { name: 'Sonraki adım' });
    await guide.getByRole('button', { name: 'Sayı klasörünü seç' }).press('Enter');
    const picker = page.getByLabel('Sayı klasörü seç');
    await expect(picker).toBeFocused();
    await picker.setInputFiles(folder);
    await expect(page.getByText('3 dosyadan 3 tanesi seçildi')).toBeVisible();
    await page.getByRole('button', { name: 'Seçilenleri projeye aktar' }).press('Enter');
    await expect(page.getByText('2 eklendi · 1 zaten kayıtlı · 0 dosya incelenmeli')).toBeVisible();
    await page.getByRole('button', { name: 'Proje kayıtlarını ve sonraki adımı gör' }).press('Enter');
    await expect(page.getByRole('region', { name: 'Sayı üretim akışı' }).getByRole('button')).toHaveCount(6);
    await guide.getByRole('button', { name: 'Sayı planını aç' }).press('Enter');
    await expect(page.getByRole('button', { name: 'Plana Ekle' })).toBeVisible();
    await expect(page.locator('#fw-workspace-view')).toBeFocused();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
