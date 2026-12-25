import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';

const syntheticProject = '[G2 SYNTHETIC TEST] Editorial E2E workspace';
const projectSelect = 'Aktif Yayın Projesi';
const sections = 'Ana Çalışma Alanı Bölümleri';

async function openSyntheticProject(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'FolioWeave Studio' })).toBeVisible();
  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await expect(page.getByRole('heading', { name: syntheticProject })).toBeVisible();
}

async function loadDashboardFixture(page: Page, key: string) {
  const fixture = page.getByText(new RegExp(`${key.replace('.', '\\.')}(?: \\(|$)`)).locator('xpath=../..');
  await fixture.getByRole('button', { name: 'Fikstürü Ayrıştır ve Test Et' }).click();
  await expect(page.getByRole('status')).toContainText(key);
}

async function createSectionConstraintProject(page: Page, name: string) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill(name);
  await page.getByLabel('Dergi / Yayın Adı *').fill('Synthetic Section Constraints Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();

  const upload = async (file: { name: string; buffer: Buffer }) => {
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer });
    await expect(page.getByRole('status')).toContainText(file.name);
  };
  await upload({ name: 'section-constraints-layout.idml', buffer: await buildSyntheticIdmlBuffer('threaded-story') });
  await openSection(page, /Kontrol Merkezi/);
  await upload({ name: 'section-constraints-article.docx', buffer: await buildSyntheticDocxBuffer('plain-article') });
  await openSection(page, /Sayı Planlayıcı/);
}

async function openSection(page: Page, name: RegExp) {
  await page.getByRole('navigation', { name: sections }).getByRole('button', { name }).click();
}

test('launches, creates an empty project, and switches to a selected synthetic project', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Mizan & Bellek/ })).toBeVisible();
  await expect(page.getByText('ÖRNEK VERİ (SAMPLE DATA):')).toBeVisible();

  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill('G2 Empty E2E Project');
  await page.getByLabel('Dergi / Yayın Adı *').fill('G2 Empty Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('status')).toContainText('temiz çalışma alanı');
  await expect(page.getByRole('heading', { name: 'G2 Empty E2E Project' })).toBeVisible();

  await openSection(page, /Dergi Arşivi/);
  await expect(page.getByText(/Henüz içe aktarılmış bir IDML veya PDF dosyası yok/)).toBeVisible();
  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await expect(page.getByLabel(projectSelect)).toHaveValue(/proj-/);
  await expect(page.getByRole('button', { name: /G2-synthetic-layout\.idml/ })).toBeVisible();
});

test('edits persisted section constraints accessibly and blocks navigation while the plan is dirty', async ({ page }) => {
  const projectName = `[Section Constraints E2E] ${Date.now()}`;
  await createSectionConstraintProject(page, projectName);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  const membership = page.getByLabel('Bölüm kimliği sıra 1');
  const sectionId = await membership.locator('option').nth(1).getAttribute('value');
  expect(sectionId).toBeTruthy();
  await membership.selectOption(sectionId!);
  const sectionName = page.getByLabel('Bölüm adı');
  await sectionName.fill('Dosya');

  const projectsResponse = await page.request.get('/api/projects');
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((candidate) => candidate.name === projectName);
  expect(project).toBeTruthy();
  const initialSnapshot = await (await page.request.get(`/api/projects/${project!.projectId}`)).json();
  const currentPlan = initialSnapshot.issuePlans[0];
  expect(currentPlan).toBeTruthy();

  const saveInitialResponse = page.waitForResponse((candidate) => candidate.url().endsWith(`/api/issue-plans/${currentPlan.planId}`) && candidate.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await saveInitialResponse).status()).toBe(200);
  await expect(page.getByRole('status').filter({ hasText: 'olarak kaydedildi' })).toBeVisible();

  const editorAudit = await new AxeBuilder({ page }).include('[aria-labelledby="section-constraints-heading"]').analyze();
  expect(editorAudit.violations).toEqual([]);
  await sectionName.fill('Dosya Özel Sayısı');
  const saveRenameResponse = page.waitForResponse((candidate) => candidate.url().endsWith(`/api/issue-plans/${currentPlan.planId}`) && candidate.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await saveRenameResponse).status()).toBe(200);
  await expect(page.getByRole('status').filter({ hasText: /v\d+ olarak kaydedildi/ })).toBeVisible();

  const savedPlanResponse = await page.request.get(`/api/issue-plans/${currentPlan.planId}`);
  const savedPlan = (await savedPlanResponse.json()).plan;
  expect(savedPlan.sectionConstraints[0].sectionId).toBe(sectionId);
  expect(savedPlan.articles[0].sectionId).toBe(sectionId);
  expect(savedPlan.sectionConstraints[0].sectionLabel).toBe('Dosya Özel Sayısı');

  await page.reload();
  await openSection(page, /Sayı Planlayıcı/);
  await expect(page.getByLabel('Bölüm kimliği sıra 1')).toBeDisabled();
  await expect(page.getByLabel('Bölüm adı')).toHaveValue('Dosya Özel Sayısı');
  await page.getByLabel('Bölüm adı').fill('Kaydedilmemiş son ad');
  await page.getByRole('button', { name: /Mizanpa.*Çalışma Alanı/ }).click();
  await expect(page.getByRole('heading', { name: currentPlan.issueTitle })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Kaydedilmemiş sayı planı taslağı' })).toBeVisible();
});

test('clears saved optional numeric section constraints without losing other section state', async ({ page }) => {
  const projectName = `[Optional Section Constraint Removal] ${Date.now()}`;
  await createSectionConstraintProject(page, projectName);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  const membership = page.getByLabel('Bölüm kimliği sıra 1');
  const sectionId = await membership.locator('option').nth(1).getAttribute('value');
  expect(sectionId).toBeTruthy();
  await membership.selectOption(sectionId!);

  const optionalFields = [
    ['Sabit başlangıç sayfası', '17'],
    ['Sabit sayfa sayısı', '4'],
    ['En az sayfa', '2'],
    ['En çok sayfa', '6'],
  ] as const;
  for (const [label, value] of optionalFields) await page.getByLabel(label).fill(value);
  const keyboardStartPage = page.getByLabel('Sabit başlangıç sayfası');
  await keyboardStartPage.focus();
  await keyboardStartPage.press('ArrowUp');
  await keyboardStartPage.press('ArrowDown');
  await expect(keyboardStartPage).toHaveValue('17');
  await page.getByRole('checkbox', { name: /bölümünü kilitle/i }).check();
  for (const [label] of optionalFields) await expect(page.getByLabel(label)).toBeDisabled();
  await page.getByRole('checkbox', { name: /bölümünü kilitle/i }).uncheck();

  const projectsResponse = await page.request.get('/api/projects');
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((candidate) => candidate.name === projectName);
  expect(project).toBeTruthy();
  const snapshot = await (await page.request.get(`/api/projects/${project!.projectId}`)).json();
  const plan = snapshot.issuePlans[0];
  const sourceIdentity = snapshot.files.map((file: { fileId: string; sha256: string }) => [file.fileId, file.sha256]);
  const initialSave = page.waitForResponse((response) => response.url().endsWith(`/api/issue-plans/${plan.planId}`) && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await initialSave).status()).toBe(200);

  const persisted = (await (await page.request.get(`/api/issue-plans/${plan.planId}`)).json()).plan;
  const persistedVersion = persisted.version;
  expect(persisted.sectionConstraints[0]).toMatchObject({ sectionId, locked: false, lockedStartPage: 17, fixedPageCount: 4, minPageBudget: 2, maxPageBudget: 6 });

  await page.reload();
  await openSection(page, /Sayı Planlayıcı/);
  await page.getByLabel('En çok sayfa').fill('3');
  await expect(page.getByText(/sabit sayfa sayısı en düşük\/en yüksek bütçe aralığıyla çelişiyor/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /Doğrula ve Kaydet/ })).toBeDisabled();
  const lockedStart = page.getByLabel('Sabit başlangıç sayfası');
  await lockedStart.fill('');
  await page.getByLabel('Sabit sayfa sayısı').fill('');
  await page.getByLabel('En az sayfa').fill('');
  await page.getByLabel('En çok sayfa').fill('');
  const clearedValues = await Promise.all(optionalFields.map(([label]) => page.getByLabel(label).inputValue()));
  expect(clearedValues).toEqual(['', '', '', '']);
  await expect(page.getByText(/sabit sayfa sayısı en düşük\/en yüksek bütçe aralığıyla çelişiyor/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Doğrula ve Kaydet/ })).toBeEnabled();
  await page.getByRole('button', { name: /Mizanpa.*Çalışma Alanı/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Kaydedilmemiş sayı planı taslağı' })).toBeVisible();
  await expect(page.getByRole('heading', { name: plan.issueTitle })).toBeVisible();

  const clearSave = page.waitForResponse((response) => response.url().endsWith(`/api/issue-plans/${plan.planId}`) && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await clearSave).status()).toBe(200);
  const removedResponse = await page.request.get(`/api/issue-plans/${plan.planId}`);
  const removedPlan = (await removedResponse.json()).plan;
  const exportResponse = await page.request.get(`/api/issue-plans/${plan.planId}/export`);
  const exportedPlan = (await exportResponse.json()).issuePlan;
  expect(removedPlan.version).toBe(persistedVersion + 1);
  expect(removedPlan.sectionConstraints[0]).toEqual({ sectionId, sectionLabel: 'Yeni bölüm', orderIndex: 0, locked: false, startPageParity: 'any' });
  expect(exportedPlan.sectionConstraints[0]).toEqual(removedPlan.sectionConstraints[0]);
  expect(removedPlan.articles[0].sectionId).toBe(sectionId);
  expect(removedPlan.articles[0].targetIssueFileId).toBe(persisted.articles[0].targetIssueFileId);
  expect(removedPlan.articles[0].targetStoryId).toBe(persisted.articles[0].targetStoryId);
  const afterSnapshot = await (await page.request.get(`/api/projects/${project!.projectId}`)).json();
  expect(afterSnapshot.files.map((file: { fileId: string; sha256: string }) => [file.fileId, file.sha256])).toEqual(sourceIdentity);
  const stalePatch = await page.request.patch(`/api/issue-plans/${plan.planId}`, {
    data: { expectedVersion: persistedVersion, issueTitle: 'Stale edit' },
  });
  expect(stalePatch.status()).toBe(409);
  await page.reload();
  await openSection(page, /Sayı Planlayıcı/);
  for (const [label] of optionalFields) await expect(page.getByLabel(label)).toHaveValue('');
});

test('same-origin browser status GET allows omitted Origin only behind pairing authentication', async ({ page }) => {
  await page.goto('/local-pairing');
  await page.getByLabel('Local pairing secret').fill('e2e-only-synthetic-local-pairing-secret-123456');
  const pairPromise = page.waitForResponse((response) => response.url().endsWith('/api/local-identity/pair'));
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  expect((await pairPromise).status()).toBe(200);
  await page.goto('/');
  const requestPromise = page.waitForRequest((request) => request.url().includes('/api/native-discovery/sessions/browser-header-probe'));
  const statusPromise = page.evaluate(async () => (await fetch('/api/native-discovery/sessions/browser-header-probe', { cache: 'no-store' })).status);
  const [request, status] = await Promise.all([requestPromise, statusPromise]);
  const headers = await request.allHeaders();
  expect(status).toBe(404);
  expect(headers['sec-fetch-site']).toBe('same-origin');
  expect(headers.host).toBe(new URL(page.url()).host);
  expect(headers.origin).toBeUndefined();
});

test('local pairing page submits through natural same-origin browser headers and receives an HttpOnly cookie', async ({ page, context }) => {
  await page.goto('/local-pairing');
  const requestPromise = page.waitForRequest((request) => request.url().endsWith('/api/local-identity/pair'));
  await page.getByLabel('Local pairing secret').fill('e2e-only-synthetic-local-pairing-secret-123456');
  const responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/local-identity/pair'));
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  const [response, request] = await Promise.all([responsePromise, requestPromise]);
  const headers = await request.allHeaders();
  expect(response.status()).toBe(200);
  expect(headers.origin).toBe(new URL(page.url()).origin);
  expect(headers['sec-fetch-site']).toBe('same-origin');
  expect(await page.getByRole('status').textContent()).toBe('Local owner session established.');
  const cookie = (await context.cookies()).find((item) => item.name === 'folio_local_session');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe('Strict');
});

test('inspects IDML and source PDF separately, compares panes, and changes the selected source PDF', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Dergi Arşivi/);
  await page.getByRole('button', { name: /G2-synthetic-layout\.idml/ }).click();
  await expect(page.getByText(/aktif öykü \/ 1 yetim öykü/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Yaklaşık IDML yapısal önizlemesi' })).toBeVisible();

  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: 'Yan Yana Karşılaştır' }).click();
  const idmlPane = page.getByRole('region', { name: 'Yaklaşık yapısal IDML önizlemesi' });
  const pdfPane = page.getByRole('region', { name: 'Kaynak PDF provası' });
  await expect(idmlPane).toContainText('approximate-structural-idml');
  await expect(idmlPane).toContainText('InDesign tarafından oluşturulmuş prova değildir');
  await expect(pdfPane).toContainText('source-proof-pdf');
  await expect(page.locator('[role="status"]').filter({ hasText: 'Sayfa eşleşmesi kullanılamıyor' })).toContainText('doğrulanmış PDF–IDML sayfa karşılık verisi mevcut değil');
  await expect(pdfPane.getByText('G2-synthetic-proof.pdf · PDF')).toBeVisible();

  const sourceSelector = pdfPane.getByLabel('Kaynak PDF dosyası seçin');
  await sourceSelector.selectOption({ label: 'G2-synthetic-proof-alternate.pdf' });
  await expect(pdfPane.getByText('G2-synthetic-proof-alternate.pdf · PDF')).toBeVisible();
  await expect(pdfPane.locator('object')).toHaveAttribute('data', new RegExp(`/api/files/${await sourceSelector.inputValue()}/download\\?inline=1`));
});

test('selects frames and Stories, toggles real geometry layers, and rejects orphan editing', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Mizanpaj Çalışma Alanı/);

  const textLayer = page.getByRole('button', { name: 'Text frames: Açık' });
  await expect(textLayer).toHaveAttribute('aria-pressed', 'true');
  await textLayer.click();
  await expect(page.getByRole('button', { name: 'Text frames: Kapalı' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: /Text ·/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Text frames: Kapalı' }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Text frames: Açık' })).toHaveAttribute('aria-pressed', 'true');

  const frame = page.getByRole('button', { name: /Text ·/ }).first();
  await frame.click();
  await expect(page.locator('strong.text-sm').filter({ hasText: /Story Self=/ })).toBeVisible();
  await page.getByRole('button', { name: /Yetim Öykü \(uc29\) Reddi Test Et/ }).click();
  await expect(page.getByText(/YETIM_OYKU_HEDEFLENDI/)).toBeVisible();

  await page.getByRole('button', { name: /Story Self="uc29"/ }).click();
  await expect(page.getByText(/Hiçbir TextFrame bu öyküyü referans almıyor/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Bağlantı durumu onaylandı/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: /Seçili Öyküyü \(uc29\) Doğrula/ })).toBeDisabled();
});

test('keeps ambiguous and legacy geometry visibly unresolved', async ({ page }) => {
  await page.goto('/');
  const projectsResponse = await page.request.get('/api/projects');
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const legacy = projects.find((project) => project.name === '[G2 SYNTHETIC TEST] Legacy and ambiguous geometry');
  expect(legacy).toBeTruthy();
  await page.route(`**/api/projects/${legacy!.projectId}`, async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    for (const report of Object.values(snapshot.idmlReports) as Array<Record<string, any>>) {
      for (const frame of report.textFrames ?? []) {
        delete frame.rawBounds;
        delete frame.worldBounds;
        delete frame.resolutionConfidence;
        if (frame.frameId === 'tf_table_holder') {
          frame.geometry = { geometryResolution: 'ambiguous', coordinateFrame: 'page-local', pageAssignment: { status: 'unresolved', reason: 'Synthetic cross-page ambiguity', candidatePageIds: [] } };
          frame.worldBounds = null;
        } else {
          delete frame.geometry;
        }
      }
    }
    await route.fulfill({ response, json: snapshot });
  });
  await page.getByLabel(projectSelect).selectOption({ label: '[G2 SYNTHETIC TEST] Legacy and ambiguous geometry' });
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: /Forma u600/ }).click();
  const inspector = page.getByRole('region', { name: 'Geometry inspector' });
  await expect(inspector).toContainText('Geometri: ambiguous');
  await expect(inspector).toContainText('Synthetic cross-page ambiguity');
  await expect(inspector).toContainText('Geometri: unsupported');
  await expect(inspector).toContainText('Raw bounds:');
  await expect(inspector).not.toContainText(/verified|native-app-verified/i);
});

test('reports a missing PDF and keeps unmatched source and structural panes distinct', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill('G2 Missing PDF Project');
  await page.getByLabel('Dergi / Yayın Adı *').fill('G2 Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: 'G2 Missing PDF Project' })).toBeVisible();

  await loadDashboardFixture(page, 'two-stories.idml');

  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: 'Yan Yana Karşılaştır' }).click();
  await expect(page.getByRole('region', { name: 'Yaklaşık yapısal IDML önizlemesi' })).toContainText('approximate-structural-idml');
  await expect(page.getByRole('region', { name: 'Kaynak PDF provası' })).toContainText('Henüz yüklenmiş bir kaynak PDF provası yok.');

});

test('navigates QC findings and issue-plan targets to current layout selections', async ({ page }) => {
  await page.goto('/');
  await loadDashboardFixture(page, 'broken-ref.idml');
  await openSection(page, /Kalite Kontrol/);
  await expect(page.getByRole('heading', { name: /Yapısal Tutarlılık/ })).toBeVisible();
  await expect(page.getByText(/DANGLING_PARENT_STORY/)).toBeVisible();
  await expect(page.getByText(/BROKEN_THREAD_LINK/)).toBeVisible();
  await page.getByRole('button', { name: 'Bulgunun nesnesini mizanpaj alanında aç' }).first().click();
  await expect(page.getByRole('heading', { name: /Yapısal Forma Şeması/ })).toBeVisible();

  await page.getByLabel(projectSelect).selectOption({ label: 'Mizan & Bellek — Sayı 49 Hazırlık (ÖRNEK VERİ)' });
  await openSection(page, /Sayı Planlayıcı/);
  await expect(page.getByRole('heading', { name: /Sayı 49/ })).toBeVisible();
  const route = page.getByRole('button', { name: /Story hedefini mizanpajda incele/ });
  await expect(route.first()).toBeVisible();
  await route.first().click();
  await expect(page.getByRole('heading', { name: /Yapısal Forma Şeması/ })).toBeVisible();
  const storyFlow = page.getByRole('region', { name: 'Öykü Akışı' });
  await expect(storyFlow).toBeVisible();
  await expect(storyFlow).toContainText(/Story [^ ]+/);
  await expect(storyFlow).toContainText(/Metin Çerçevesi Zinciri/);
  await expect(storyFlow).toContainText('Gözlenen sayfalar:');
  await expect(storyFlow).toContainText('Gözlenen formalıklar:');
  await expect(storyFlow).toContainText('Gerçek taşma ölçülmedi');
  await expect(storyFlow.getByRole('button', { name: 'Devam önerilerini hesapla' })).toBeDisabled();
});

test('provides native adapter unavailable messaging without claiming a render', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Dışa Aktarım/);
  await expect(page.getByText('Native InDesign integration not yet connected')).toBeVisible();
  await expect(page.getByText(/Yerel Adobe InDesign bağlantısı henüz yapılandırılmadı/)).toBeVisible();
  await page.getByRole('button', { name: 'InDesign Adaptör Durumunu Sorgula' }).click();
  await expect(page.getByText(/Durum \(RenderStatus\): not-configured/)).toBeVisible();
  await expect(page.getByText(/Yok \(Yerel InDesign bağlı değil\)/)).toBeVisible();
  await expect(page.getByText(/native-app-verified|InDesign tarafından oluşturulmuş/)).toHaveCount(0);
});

test('composes a synthetic output, reports its status, and reopens the completed record', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Sayı Planlayıcı/);
  await page.getByRole('button', { name: 'Plana Ekle' }).click();
  const storyBinding = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const bindingValue = await storyBinding.locator('option').evaluateAll((options) => options.find((option) => /Story u310/.test(option.textContent ?? ''))?.getAttribute('value'));
  expect(bindingValue).toBeTruthy();
  await storyBinding.selectOption(bindingValue!);
  await page.getByLabel('Bu makalenin bu etkin Story bağlantısını onaylıyorum.').check();
  const storyFlowRoute = page.getByRole('button', { name: /Story hedefini mizanpajda incele/ });
  await expect(storyFlowRoute.first()).toBeDisabled();
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  await expect(page.getByText(/Sayı planı doğrulandı ve v\d+ olarak kaydedildi/)).toBeVisible();

  await expect(storyFlowRoute.first()).toBeVisible();
  await expect(storyFlowRoute.first()).toBeEnabled();
  await storyFlowRoute.first().click();
  const storyFlow = page.getByRole('region', { name: 'Öykü Akışı' });
  await expect(storyFlow).toBeVisible();
  await expect(storyFlow.getByRole('button', { name: 'Devam önerilerini hesapla' })).toBeEnabled();
  const projectId = await page.getByLabel(projectSelect).inputValue();
  const readOnlySnapshot = async () => {
    const response = await page.request.get(`/api/projects/${encodeURIComponent(projectId)}`);
    expect(response.ok()).toBeTruthy();
    const snapshot = await response.json();
    return JSON.stringify({
      files: snapshot.files.map(({ fileId, sha256 }: { fileId: string; sha256: string }) => ({ fileId, sha256 })),
      plans: snapshot.issuePlans.map(({ planId, version, articles }: { planId: string; version: number; articles: unknown[] }) => ({ planId, version, articles })),
      compositionIds: snapshot.issueCompositions.map(({ compositionId }: { compositionId: string }) => compositionId),
    });
  };
  const beforeStoryFlow = await readOnlySnapshot();
  await storyFlow.getByRole('button', { name: 'Devam önerilerini hesapla' }).click();
  await expect(storyFlow.getByRole('heading', { name: 'Devam Sayfası Önerisi — çevrimdışı değerlendirme' })).toBeVisible();
  await expect(storyFlow).toContainText('Gerçek taşma ölçülmedi');
  await expect(storyFlow.getByText('Mevcut zinciri koru')).toBeVisible();
  await expect(storyFlow.getByText('İnceleme gerektiren devam sayfası')).toBeVisible();
  await expect(storyFlow).toContainText('Kaynak IDML’de gözlenen Story zinciri korunur.');
  await expect(storyFlow).not.toContainText('Retain the observed source thread');
  await expect(storyFlow).not.toContainText(/InDesign'a Uygula|InDesign’da Uygula/);
  await expect(storyFlow).toContainText('Font ve glif ölçüleri bilinmiyor.');
  const storyFlowA11y = await new AxeBuilder({ page }).include('[aria-labelledby="story-flow-review-title"]').analyze();
  expect(storyFlowA11y.violations).toEqual([]);
  expect(await readOnlySnapshot()).toBe(beforeStoryFlow);

  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('radio', { name: 'Tek makale' }).check();
  const storyMappings = page.getByLabel('Etkin Story');
  const styleMappings = page.getByLabel('Mevcut paragraf stili');
  const characterMappings = page.getByLabel('Mevcut karakter stili');
  const blockCount = await storyMappings.count();
  expect(blockCount).toBeGreaterThan(0);
  expect(await styleMappings.count()).toBe(blockCount);
  for (let index = 0; index < blockCount; index += 1) {
    const storyOption = await storyMappings.nth(index).locator('option').evaluateAll((options) => options.find((option) => /u310/.test(option.textContent ?? ''))?.getAttribute('value'));
    expect(storyOption).toBeTruthy();
    await storyMappings.nth(index).selectOption(storyOption!);
    await styleMappings.nth(index).selectOption({ index: 1 });
  }
  for (let index = 0; index < await characterMappings.count(); index += 1) {
    await characterMappings.nth(index).selectOption({ index: 1 });
  }
  await page.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ }).check();
  await page.getByRole('button', { name: 'Tek makale taslağı oluştur' }).click();
  const compositionStatus = page.getByRole('status').filter({ hasText: /Native InDesign durumu/ });
  await expect(compositionStatus).toContainText('Native InDesign durumu: doğrulanmadı');
  await expect(page.getByText('Native InDesign renderı: NOT TESTED.')).toBeVisible();

  await openSection(page, /Kontrol Merkezi/);
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  const reopen = page.getByLabel('Tamamlanmış yapısal sayıyı yeniden aç');
  await expect(reopen).toBeVisible();
  await expect(reopen.locator('option')).toHaveCount(1);
  await expect(page.getByRole('status').filter({ hasText: /Önceki tamamlanmış kayıt/ })).toBeVisible();
  await page.getByLabel(projectSelect).selectOption({ label: '[G2 SYNTHETIC TEST] Legacy and ambiguous geometry' });
  await expect(page.getByRole('region', { name: 'Öykü Akışı' })).toHaveCount(0);
});

test('keeps navigation, proof panes, filenames, and focus usable at required widths', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: 'Yan Yana Karşılaştır' }).click();

  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      overflowing: Array.from(document.querySelectorAll("body *")).map((element) => ({ tag: element.tagName, cls: (element as HTMLElement).className, right: (element as HTMLElement).getBoundingClientRect().right })).filter((item) => item.right > document.documentElement.clientWidth + 1).slice(0, 8),
      viewportWidth: document.documentElement.clientWidth,
      filename: document.querySelector('[aria-label="Kaynak PDF provası"]')?.textContent ?? '',
      nav: document.querySelector('[aria-label="Ana Çalışma Alanı Bölümleri"]')?.getBoundingClientRect(),
      pdf: document.querySelector('[aria-label="Kaynak PDF provası"]')?.getBoundingClientRect(),
      idml: document.querySelector('[aria-label="Yaklaşık yapısal IDML önizlemesi"]')?.getBoundingClientRect(),
    }));
    expect(metrics.documentWidth, `${width}px document width; overflowing=${JSON.stringify(metrics.overflowing)}`).toBeLessThanOrEqual(metrics.viewportWidth);
    expect(metrics.filename).toContain('G2-synthetic-proof.pdf');
    expect(metrics.nav?.width).toBeGreaterThan(0);
    expect(metrics.pdf?.width).toBeGreaterThan(0);
    expect(metrics.idml?.width).toBeGreaterThan(0);
    if (width >= 1024) expect(metrics.pdf!.x).toBeGreaterThan(metrics.idml!.x);
  }

  await page.goto('/');
  await page.setViewportSize({ width: 375, height: 900 });
  await page.keyboard.press('Tab');
  const skipLink = page.getByRole('link', { name: 'Ana içeriğe geç' });
  await expect(skipLink).toBeFocused();
  const focus = await skipLink.evaluate((element) => getComputedStyle(element).boxShadow);
  expect(focus).not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
});

test('announces upload errors and passes axe checks on empty and comparison states', async ({ page }) => {
  const checkA11y = async () => {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(200);
    return new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  };
  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill('G2 A11y Empty Project');
  await page.getByLabel('Dergi / Yayın Adı *').fill('G2 Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: 'G2 A11y Empty Project' })).toBeVisible();
  await page.getByRole('button', { name: 'Kapat' }).click();
  let results = await checkA11y();
  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);

  await openSyntheticProject(page);
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: 'Yan Yana Karşılaştır' }).click();
  results = await checkA11y();
  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);

  await openSection(page, /Sayı Planlayıcı/);
  results = await checkA11y();
  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);

  await openSection(page, /Kontrol Merkezi/);
  await page.getByLabel(/Gerçek Dosya Yükle/).setInputFiles({ name: 'synthetic-invalid.idml', mimeType: 'application/octet-stream', buffer: Buffer.from('synthetic invalid archive') });
  await expect(page.getByRole('alert')).toContainText('Dosya Reddedildi');
});

test('recovers from draft deadlocks, previews optimization dry-run, and completes reviewed persisted section transitions', async ({ page }) => {
  const projectName = `[Planner Full Workflow E2E] ${Date.now()}`;
  await createSectionConstraintProject(page, projectName);

  // Add second article so we can test membership reassignment and section removal
  await openSection(page, /Kontrol Merkezi/);
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: 'second-article.docx',
    mimeType: 'application/octet-stream',
    buffer: await buildSyntheticDocxBuffer('simple-article'),
  });
  await expect(page.getByRole('status')).toContainText('second-article.docx');
  await openSection(page, /Sayı Planlayıcı/);

  // 1. Draft deadlock recovery: add draft section, remove it directly, re-select draft sectionId freely, and discard dirty draft via "Taslağı bırak"
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  const membership1 = page.getByLabel('Bölüm kimliği sıra 1');
  const draftSectionId = await membership1.locator('option').nth(1).getAttribute('value');
  expect(draftSectionId).toBeTruthy();
  await membership1.selectOption(draftSectionId!);
  // Baseline-gated: draft sectionId remains editable before save!
  await expect(membership1).toBeEnabled();
  await membership1.selectOption('');
  await expect(membership1).toHaveValue('');
  // Direct removal of draft-only section constraint
  await page.getByRole('button', { name: /Taslak kısıtı kaldır/i }).click();
  await expect(page.getByRole('button', { name: 'Taslağı bırak' })).toBeVisible();

  // Dirty draft blocks navigation until "Taslağı bırak" is clicked
  await openSection(page, /Kontrol Merkezi/);
  await expect(page.getByRole('status').filter({ hasText: 'Kaydedilmemiş sayı planı taslağı' })).toBeVisible();
  await page.getByRole('button', { name: 'Taslağı bırak' }).click();
  await expect(page.getByRole('button', { name: 'Taslağı bırak' })).toHaveCount(0);
  await openSection(page, /Kontrol Merkezi/);
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible();
  await openSection(page, /Sayı Planlayıcı/);

  // 2. Add two articles + two sections, preview dry-run optimization without saving
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  const sec1Id = await page.getByLabel('Bölüm kimliği sıra 1').locator('option').nth(1).getAttribute('value');
  const sec2Id = await page.getByLabel('Bölüm kimliği sıra 2').locator('option').nth(2).getAttribute('value');
  expect(sec1Id && sec2Id).toBeTruthy();
  await page.getByLabel('Bölüm kimliği sıra 1').selectOption(sec1Id!);
  await page.getByLabel('Bölüm kimliği sıra 2').selectOption(sec2Id!);

  const previewResponse = page.waitForResponse((res) => res.url().includes('/issue-plans/optimize-preview') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Bütçe ve Yerleşim Önizle' }).click();
  expect((await previewResponse).status()).toBe(200);
  const previewRegion = page.locator('[aria-labelledby="optimization-preview-heading"]');
  await expect(previewRegion).toBeVisible();
  await expect(previewRegion).toContainText('heuristic-unmeasured');
  await expect(previewRegion).toContainText('nativeLayoutVerified: false');

  // Save initial two-section plan
  const projects = (await (await page.request.get('/api/projects')).json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((p) => p.name === projectName)!;
  const planId = (await (await page.request.get(`/api/projects/${project.projectId}`)).json()).issuePlans[0].planId as string;

  const saveInitial = page.waitForResponse((res) => res.url().endsWith(`/api/issue-plans/${planId}`) && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await saveInitial).status()).toBe(200);

  // 3. Persisted section transition dialog: remove second persisted section and merge its article into first section
  await page.getByRole('button', { name: /Bölümü kaldır \(İncelemeli\)/i }).nth(1).click();
  const dialog = page.getByRole('dialog', { name: 'İncelemeli Bölüm Kaldırma Onayı' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Kaldırılan bölümdeki makalelerin hedefi').selectOption(sec1Id!);
  await dialog.getByLabel('İnceleme gerekçesi (zorunlu)').fill('İki bölüm tek dosya altında birleştirildi.');
  await dialog.getByRole('checkbox').check();

  const transitionSave = page.waitForResponse((res) => res.url().endsWith(`/api/issue-plans/${planId}`) && res.request().method() === 'PATCH');
  await dialog.getByRole('button', { name: 'İncelemeli Geçişi Kaydet' }).click();
  expect((await transitionSave).status()).toBe(200);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'İncelemeli bölüm geçişi kaydedildi' })).toBeVisible();

  const transitions = (await (await page.request.get(`/api/issue-plans/${planId}/transitions`)).json()).transitions;
  expect(transitions).toHaveLength(1);
  expect(transitions[0].transitionType).toBe('remove-section');
  expect(transitions[0].reason).toBe('İki bölüm tek dosya altında birleştirildi.');
});

