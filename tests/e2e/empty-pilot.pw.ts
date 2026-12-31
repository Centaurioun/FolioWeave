import { expect, test } from '@playwright/test';

test('an empty workspace keeps pairing and project decisions separate', async ({page}) => {
  const decisions: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/editor-proposals/decision')) decisions.push(request.method());
  });
  await page.goto('/');
  const review = page.getByRole('button',{name:'Bekleyen önerileri getir'});
  await review.click();
  await expect(page.getByText('Önerileri görmek için bu tarayıcıyı eşleştirin')).toBeVisible();
  await expect(page.getByText('Synthetic pilot',{exact:true})).toHaveCount(0);
  await page.goto('/local-pairing');
  await page.getByLabel('Yerel eşleştirme anahtarı').fill('e2e-only-synthetic-local-pairing-secret-123456');
  await page.getByRole('button',{name:'Bu tarayıcıyı eşleştir'}).click();
  await page.getByRole('link',{name:'Bekleyen önerileri incele'}).click();
  await expect(page.getByText('Synthetic pilot',{exact:true})).toBeVisible();
  const idle = await page.context().newPage();
  await idle.clock.install();
  await idle.goto('/#oneriler');
  const confirm = idle.getByRole('button',{name:'Onayla ve uygula'});
  await expect(confirm).toBeVisible();
  await idle.clock.fastForward('16:00');
  await expect(confirm).toHaveCount(0);
  await expect(idle.getByText(/Önerinin süresi doldu/)).toBeVisible();
  await idle.close();
  expect(decisions).toEqual([]);
  const result = page.waitForResponse(r => r.url().endsWith('/api/editor-proposals/decision'));
  await page.getByRole('button',{name:'Onayla ve uygula'}).click();
  expect(await (await result).json()).toMatchObject({state:'applied'});
  expect(decisions).toEqual(['POST']);
  await review.click();
  await expect(page.getByText('Bekleyen öneri yok.')).toBeVisible();
});
