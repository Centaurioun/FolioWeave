import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import JSZip from 'jszip';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../../packages/fixtures/src/index.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

async function getLocalApiHeaders(page: Page): Promise<Record<string, string>> {
  let token = await page.evaluate(
    () => document.querySelector<HTMLMetaElement>('meta[name="folioweave-local-token"]')?.content ?? ''
  );
  if (!token) {
    const html = await (await page.request.get('/')).text();
    token = html.match(/<meta\s+name="folioweave-local-token"\s+content="([^"]+)"/i)?.[1] ?? '';
  }
  expect(token.length).toBeGreaterThan(0);
  return { 'X-FolioWeave-Local-Token': token };
}

async function createComposerContext(page: Page, contextId: string) {
  const headers = await getLocalApiHeaders(page);
  const createResponse = await page.request.post('/api/projects', {
    headers,
    data: { name: `[Composer Context E2E] ${contextId} ${Date.now()}`, publicationTitle: 'Synthetic Context Press' },
  });
  expect(createResponse.status()).toBe(201);
  const { project } = await createResponse.json() as { project: { projectId: string } };
  const upload = async (filename: string, buffer: Buffer) => {
    const response = await page.request.post(`/api/projects/${project.projectId}/files`, {
      headers,
      multipart: { file: { name: filename, mimeType: 'application/octet-stream', buffer } },
    });
    expect(response.status(), await response.text()).toBe(201);
  };
  await upload('context-primary.idml', await buildSyntheticIdmlBuffer('three-active-stories'));
  await upload('context-alternate.idml', await buildSyntheticIdmlBuffer('three-active-stories'));
  await upload('context-article-a.docx', await buildSyntheticDocxBuffer('simple-article'));
  await upload('context-article-b.docx', await buildSyntheticDocxBuffer('simple-article'));

  const initialResponse = await page.request.get(`/api/projects/${project.projectId}`, { headers });
  expect(initialResponse.status()).toBe(200);
  const initial = await initialResponse.json();
  const primary = initial.files.find((file: { kind: string; originalName: string }) =>
    file.kind === 'idml' && file.originalName === 'context-primary.idml');
  const alternate = initial.files.find((file: { kind: string; originalName: string }) =>
    file.kind === 'idml' && file.originalName === 'context-alternate.idml');
  const report = initial.idmlReports[primary.fileId];
  const activeStories = report.stories.filter((story: { isActive: boolean; editSafety: string; unsupportedConstructs: string[] }) =>
    story.isActive && story.editSafety === 'safe-editable' && story.unsupportedConstructs.length === 0);
  expect(activeStories.length).toBeGreaterThanOrEqual(2);
  expect(initial.articles.length).toBe(2);
  const initialPlan = initial.issuePlans[0] as VersionedIssuePlan;
  const archetypeId = initial.archetypes?.[0]?.archetypeId ?? 'synthetic-source-grounded';
  const planItems = initial.articles.map((article: { articleId: string }, index: number) => ({
    articleId: article.articleId,
    position: index + 1,
    sectionLabel: `Synthetic ${index + 1}`,
    archetypeCandidates: [archetypeId],
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
    targetIssueFileId: primary.fileId,
    targetStoryId: activeStories[index]!.storyId,
    bindingStatus: 'confirmed' as const,
    locked: false,
    reviewRequired: false,
  }));
  const patchResponse = await page.request.patch(`/api/issue-plans/${initialPlan.planId}`, {
    headers,
    data: { expectedVersion: initialPlan.version, articles: planItems },
  });
  expect(patchResponse.status(), await patchResponse.text()).toBe(200);
  const snapshotResponse = await page.request.get(`/api/projects/${project.projectId}`, { headers });
  expect(snapshotResponse.status()).toBe(200);
  const snapshot = await snapshotResponse.json();
  const planA = snapshot.issuePlans[0] as VersionedIssuePlan;
  const sourceReport = snapshot.idmlReports[primary.fileId];
  return {
    contextId,
    projectId: project.projectId,
    sourceIdmlFileId: primary.fileId,
    alternateSourceIdmlFileId: alternate.fileId,
    planA,
    planB: { ...planA, planId: `${planA.planId}-context-b` },
    idmlSources: snapshot.files.filter((file: { kind: string; isSampleData?: boolean }) => file.kind === 'idml' && !file.isSampleData),
    articles: snapshot.articles,
    activeStories: sourceReport.stories,
    styles: sourceReport.styles,
  };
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

  const apiHeaders = await getLocalApiHeaders(page);
  const projectsResponse = await page.request.get('/api/projects', { headers: apiHeaders });
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((candidate) => candidate.name === projectName);
  expect(project).toBeTruthy();
  const initialSnapshot = await (await page.request.get(`/api/projects/${project!.projectId}`, { headers: apiHeaders })).json();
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

  const savedPlanResponse = await page.request.get(`/api/issue-plans/${currentPlan.planId}`, { headers: apiHeaders });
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

  const apiHeaders = await getLocalApiHeaders(page);
  const projectsResponse = await page.request.get('/api/projects', { headers: apiHeaders });
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((candidate) => candidate.name === projectName);
  expect(project).toBeTruthy();
  const snapshot = await (await page.request.get(`/api/projects/${project!.projectId}`, { headers: apiHeaders })).json();
  const plan = snapshot.issuePlans[0];
  const sourceIdentity = snapshot.files.map((file: { fileId: string; sha256: string }) => [file.fileId, file.sha256]);
  const initialSave = page.waitForResponse((response) => response.url().endsWith(`/api/issue-plans/${plan.planId}`) && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await initialSave).status()).toBe(200);

  const persisted = (await (await page.request.get(`/api/issue-plans/${plan.planId}`, { headers: apiHeaders })).json()).plan;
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
  const removedResponse = await page.request.get(`/api/issue-plans/${plan.planId}`, { headers: apiHeaders });
  const removedPlan = (await removedResponse.json()).plan;
  const exportResponse = await page.request.get(`/api/issue-plans/${plan.planId}/export`, { headers: apiHeaders });
  const exportedPlan = (await exportResponse.json()).issuePlan;
  expect(removedPlan.version).toBe(persistedVersion + 1);
  expect(removedPlan.sectionConstraints[0]).toEqual({ sectionId, sectionLabel: 'Yeni bölüm', orderIndex: 0, locked: false, startPageParity: 'any' });
  expect(exportedPlan.sectionConstraints[0]).toEqual(removedPlan.sectionConstraints[0]);
  expect(removedPlan.articles[0].sectionId).toBe(sectionId);
  expect(removedPlan.articles[0].targetIssueFileId).toBe(persisted.articles[0].targetIssueFileId);
  expect(removedPlan.articles[0].targetStoryId).toBe(persisted.articles[0].targetStoryId);
  const afterSnapshot = await (await page.request.get(`/api/projects/${project!.projectId}`, { headers: apiHeaders })).json();
  expect(afterSnapshot.files.map((file: { fileId: string; sha256: string }) => [file.fileId, file.sha256])).toEqual(sourceIdentity);
  const stalePatch = await page.request.patch(`/api/issue-plans/${plan.planId}`, {
    headers: apiHeaders,
    data: { expectedVersion: persistedVersion, issueTitle: 'Stale edit' },
  });
  expect(stalePatch.status()).toBe(409);
  await page.reload();
  await openSection(page, /Sayı Planlayıcı/);
  for (const [label] of optionalFields) await expect(page.getByLabel(label)).toHaveValue('');
});

test('same-origin browser status GET allows omitted Origin only behind pairing authentication', async ({ page }) => {
  await page.goto('/local-pairing');
  await page.getByLabel('Yerel eşleştirme anahtarı').fill('e2e-only-synthetic-local-pairing-secret-123456');
  const pairPromise = page.waitForResponse((response) => response.url().endsWith('/api/local-identity/pair'));
  await page.getByRole('button', { name: 'Bu tarayıcıyı eşleştir' }).click();
  expect((await pairPromise).status()).toBe(200);
  await page.goto('/');
  const requestPromise = page.waitForRequest((request) => request.url().includes('/api/native-discovery/sessions/browser-header-probe'));
  const statusPromise = page.evaluate(async () => {
    const token = document.querySelector<HTMLMetaElement>('meta[name="folioweave-local-token"]')?.content ?? '';
    return (await fetch('/api/native-discovery/sessions/browser-header-probe', {
      cache: 'no-store',
      headers: { 'X-FolioWeave-Local-Token': token },
    })).status;
  });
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
  await page.getByLabel('Yerel eşleştirme anahtarı').fill('e2e-only-synthetic-local-pairing-secret-123456');
  const responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/local-identity/pair'));
  await page.getByRole('button', { name: 'Bu tarayıcıyı eşleştir' }).click();
  const [response, request] = await Promise.all([responsePromise, requestPromise]);
  const headers = await request.allHeaders();
  expect(response.status()).toBe(200);
  expect(headers.origin).toBe(new URL(page.url()).origin);
  expect(headers['sec-fetch-site']).toBe('same-origin');
  await expect(page.getByRole('status')).toHaveText('Bu tarayıcı eşleştirildi.');
  await expect(page.getByLabel('Yerel eşleştirme anahtarı')).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Çalışma alanına dön'})).toHaveAttribute('href','/');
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
  const projectsResponse = await page.request.get('/api/projects', { headers: await getLocalApiHeaders(page) });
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
    const response = await page.request.get(`/api/projects/${encodeURIComponent(projectId)}`, { headers: await getLocalApiHeaders(page) });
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
  await expect(storyMappings).toHaveCount(1);
  const storyOption = await storyMappings.first().locator('option').evaluateAll((options) => options.find((option) => /u310/.test(option.textContent ?? ''))?.getAttribute('value'));
  expect(storyOption).toBeTruthy();
  await storyMappings.first().selectOption(storyOption!);
  const roleCount = await styleMappings.count();
  expect(roleCount).toBeGreaterThan(0);
  for (let index = 0; index < roleCount; index += 1) {
    await styleMappings.nth(index).selectOption({ index: 1 });
  }
  for (let index = 0; index < await characterMappings.count(); index += 1) {
    await characterMappings.nth(index).selectOption({ index: 1 });
  }
  const lossReportPanel = page.getByLabel(/kayıp muhasebesi raporu/i).first();
  await expect(lossReportPanel).toBeVisible();
  await expect(lossReportPanel).toContainText(/Genel durum:\s*supported/);
  await expect(lossReportPanel).toContainText(/Kayıp raporu SHA-256:\s*[a-f0-9]{64}/);
  const confirmCheckbox = page.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını/ });
  const composeButton = page.getByRole('button', { name: 'Tek makale taslağı oluştur' });
  await confirmCheckbox.check();
  await expect(confirmCheckbox).toBeChecked();
  await expect(composeButton).toBeEnabled();
  // Changing an input must reset the explicit review confirmation and disable submission.
  await styleMappings.first().selectOption({ index: 2 });
  await expect(confirmCheckbox).not.toBeChecked();
  await expect(composeButton).toBeDisabled();
  await styleMappings.first().selectOption({ index: 1 });
  await confirmCheckbox.check();
  await expect(composeButton).toBeEnabled();
  await composeButton.click();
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
  test.setTimeout(60_000);
  const checkA11y = async (contextLabel: string) => {
    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(results.violations, `${contextLabel}\n${JSON.stringify(results.violations, null, 2)}`).toEqual([]);
  };

  const allSections: Array<{ label: string; pattern: RegExp }> = [
    { label: '01 Kontrol Merkezi', pattern: /Kontrol Merkezi/ },
    { label: '02 Dergi Arşivi', pattern: /Dergi Arşivi/ },
    { label: '03 Tasarım DNA', pattern: /Tasarım DNA/ },
    { label: '04 İçerik Kütüphanesi', pattern: /İçerik Kütüphanesi/ },
    { label: '05 Sayı Planlayıcı', pattern: /Sayı Planlayıcı/ },
    { label: '06 Mizanpaj Çalışma Alanı', pattern: /Mizanpaj Çalışma Alanı/ },
    { label: '07 Kalite Kontrol', pattern: /Kalite Kontrol/ },
    { label: '08 Dışa Aktarım', pattern: /Dışa Aktarım/ },
    { label: '09 Ayarlar', pattern: /Ayarlar/ },
  ];

  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill('G2 A11y Empty Project');
  await page.getByLabel('Dergi / Yayın Adı *').fill('G2 Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: 'G2 A11y Empty Project' })).toBeVisible();
  await page.getByRole('button', { name: 'Kapat' }).click();

  for (const section of allSections) {
    await openSection(page, section.pattern);
    if (section.label === '07 Kalite Kontrol') {
      await expect(page.getByText('Henüz DOCX yazması yok')).toBeVisible();
      await expect(page.getByText(/Henüz gerçek IDML sayısı içe aktarılmadı/)).toBeVisible();
      await expect(page.getByText('Tüm IDML paketleri hatasız doğrulandı.')).toHaveCount(0);
    }
    await checkA11y(`empty project :: ${section.label}`);
  }

  await openSyntheticProject(page);
  for (const section of allSections) {
    await openSection(page, section.pattern);
    if (section.label === '06 Mizanpaj Çalışma Alanı') {
      await page.getByRole('button', { name: 'Yan Yana Karşılaştır' }).click();
    }
    await checkA11y(`populated project :: ${section.label}`);
  }

  // Keep CDP file-chooser interception continuously enabled before keyboard activations
  // so `updateSubscription('fileChooser')` never races with `page.keyboard.press(...)`.
  const keepFileChooserIntercepted = () => {};
  page.on('filechooser', keepFileChooserIntercepted);
  try {
    await openSection(page, /Kontrol Merkezi/);
    const uploadButton = page.getByRole('button', { name: /Gerçek Dosya Yükle/ });
    await expect(uploadButton).toBeVisible();
    await uploadButton.focus();
    await expect(uploadButton).toBeFocused();
    const enterChooserPromise = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    const enterChooser = await enterChooserPromise;
    await enterChooser.setFiles({
      name: 'synthetic-invalid.idml',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('synthetic invalid archive'),
    });
    await expect(page.getByRole('alert')).toContainText('Dosya Reddedildi');
    await expect(uploadButton).toHaveAttribute('aria-describedby', 'global-status-banner');

    await openSection(page, /İçerik Kütüphanesi/);
    const docxUploadButton = page.getByRole('button', { name: 'DOCX Yazması Yükle' });
    await docxUploadButton.focus();
    await expect(docxUploadButton).toBeFocused();
    const spaceChooserPromise = page.waitForEvent('filechooser');
    await page.keyboard.press('Space');
    const spaceChooser = await spaceChooserPromise;
    expect(spaceChooser.isMultiple()).toBe(false);
  } finally {
    page.off('filechooser', keepFileChooserIntercepted);
  }

  await page.setViewportSize({ width: 375, height: 900 });
  const fileInputDisplay = await page.locator('input[type="file"]').first().evaluate((el) => getComputedStyle(el).display);
  expect(fileInputDisplay).toBe('none');
});

test('FileUploadButton preserves visible keyboard focus, single-chooser activation, disabled guard, and same-file reselection', async ({ page }) => {
  // Attach one persistent filechooser listener before navigation so Playwright enables
  // CDP Page.setInterceptFileChooserDialog once and never toggles it off/on in a race
  // with `page.keyboard.press(...)`.
  let recordedChoosers: Array<import('@playwright/test').FileChooser> = [];
  const onFileChooser = (chooser: import('@playwright/test').FileChooser) => {
    recordedChoosers.push(chooser);
  };
  page.on('filechooser', onFileChooser);

  try {
    await openSyntheticProject(page);

    const tabToButton = async (buttonName: string) => {
      const button = page.getByRole('button', { name: buttonName, exact: true });
      await expect(button).toBeVisible();
      await page.locator('#main-content').focus();
      let reached = false;
      for (let step = 0; step < 30; step += 1) {
        await page.keyboard.press('Tab');
        if (await button.evaluate((el) => el === document.activeElement)) {
          reached = true;
          break;
        }
      }
      expect(reached, `Expected Tab navigation to reach upload button "${buttonName}"`).toBe(true);
      await expect(button).toBeFocused();
      return button;
    };

    const assertVisibleButtonFocusOutline = async (button: ReturnType<Page['getByRole']>, buttonName: string) => {
      // FileUploadButton uses Tailwind `transition-colors` (150ms, which transitions outline-color in Tailwind v4),
      // so assert the settled design-system `:focus-visible` rule via auto-retrying CSS assertions first.
      await expect(button, `${buttonName} must render a solid outline`).toHaveCSS('outline-style', 'solid');
      await expect(button, `${buttonName} outline width must match design-system rule`).toHaveCSS('outline-width', '2px');
      await expect(button, `${buttonName} outline color must match #9A3412`).toHaveCSS('outline-color', 'rgb(154, 52, 18)');
      await expect(button, `${buttonName} outline offset must match design-system rule`).toHaveCSS('outline-offset', '2px');

      const focusMetrics = await button.evaluate((el) => {
        const style = getComputedStyle(el);
        const siblingInput = el.nextElementSibling;
        const inputStyle = siblingInput ? getComputedStyle(siblingInput) : null;
        return {
          activeTag: document.activeElement?.tagName ?? null,
          isButtonActive: document.activeElement === el,
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidthPx: Number.parseFloat(style.outlineWidth),
          siblingInputTag: siblingInput?.tagName ?? null,
          siblingInputType: siblingInput?.getAttribute('type') ?? null,
          siblingInputTabIndex: siblingInput?.getAttribute('tabindex') ?? null,
          siblingInputAriaHidden: siblingInput?.getAttribute('aria-hidden') ?? null,
          siblingInputDisplay: inputStyle?.display ?? null,
          siblingInputFocused: document.activeElement === siblingInput,
        };
      });

      expect(focusMetrics.activeTag, `${buttonName} active element must be BUTTON`).toBe('BUTTON');
      expect(focusMetrics.isButtonActive, `${buttonName} button must own focus`).toBe(true);
      expect(focusMetrics.matchesFocusVisible, `${buttonName} must match :focus-visible after Tab`).toBe(true);
      expect(focusMetrics.outlineStyle, `${buttonName} must render a visible outline`).not.toBe('none');
      expect(focusMetrics.outlineWidthPx, `${buttonName} must have a nonzero outline width`).toBeGreaterThan(0);

      expect(focusMetrics.siblingInputTag).toBe('INPUT');
      expect(focusMetrics.siblingInputType).toBe('file');
      expect(focusMetrics.siblingInputTabIndex).toBe('-1');
      expect(focusMetrics.siblingInputAriaHidden).toBe('true');
      expect(focusMetrics.siblingInputDisplay).toBe('none');
      expect(focusMetrics.siblingInputFocused).toBe(false);
    };

    const activateAndAssertSingleChooser = async (key: 'Enter' | 'Space') => {
      recordedChoosers = [];
      const firstChooserPromise = page.waitForEvent('filechooser');
      await page.keyboard.press(key);
      const chooser = await firstChooserPromise;
      await page.waitForTimeout(150);
      expect(recordedChoosers, `${key} activation must open exactly one file chooser`).toHaveLength(1);
      expect(chooser.isMultiple()).toBe(false);
      return chooser;
    };

    // 1. Tab through all three upload buttons and assert visible :focus-visible outlines on the <button> (not hidden input)
    // 2. Exercise Enter and Space on representative upload buttons and assert each opens exactly one file chooser
    const uploadTargets: Array<{
      section: RegExp;
      buttonName: string;
      activationKey: 'Enter' | 'Space';
    }> = [
      { section: /Kontrol Merkezi/, buttonName: 'Gerçek Dosya Yükle (.idml, .docx, .pdf)', activationKey: 'Enter' },
      { section: /Dergi Arşivi/, buttonName: 'IDML veya Kaynak PDF Yükle', activationKey: 'Space' },
      { section: /İçerik Kütüphanesi/, buttonName: 'DOCX Yazması Yükle', activationKey: 'Enter' },
    ];

    for (const target of uploadTargets) {
      await openSection(page, target.section);
      const button = await tabToButton(target.buttonName);
      await assertVisibleButtonFocusOutline(button, target.buttonName);
      await activateAndAssertSingleChooser(target.activationKey);
    }

    // 3. Deterministic coverage for disabled activation and same-file reselection
    const projectName = `[FileUploadButton E2E] ${Date.now()}`;
    await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
    await page.getByLabel('Proje Çalışma Adı *').fill(projectName);
    await page.getByLabel('Dergi / Yayın Adı *').fill('Synthetic Upload Guard Press');
    await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
    await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

    await openSection(page, /İçerik Kütüphanesi/);
    const docxButton = await tabToButton('DOCX Yazması Yükle');
    const hiddenFileInput = docxButton.locator('xpath=following-sibling::input[@type="file"][1]');

    const sameDocxBuffer = await buildSyntheticDocxBuffer('plain-article');
    const firstUploadCaptured = createDeferred<void>();
    const releaseFirstUpload = createDeferred<void>();
    let uploadRequestCount = 0;

    await page.route('**/api/projects/*/files', async (route) => {
      if (route.request().method() === 'POST') {
        uploadRequestCount += 1;
        if (uploadRequestCount === 1) {
          firstUploadCaptured.resolve();
          await releaseFirstUpload.promise;
        }
      }
      await route.continue();
    });

    // First selection via Space: hold the POST request in flight so FileUploadButton is disabled
    const firstResponsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/projects/') && response.url().endsWith('/files') && response.request().method() === 'POST'
    );
    const firstChooser = await activateAndAssertSingleChooser('Space');
    await firstChooser.setFiles({
      name: 'same-file-reselect.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: sameDocxBuffer,
    });

    await firstUploadCaptured.promise;
    await expect(docxButton).toBeDisabled();
    await expect(hiddenFileInput).toBeDisabled();

    // Disabled control must not open a chooser via click, programmatic click, Enter, or Space
    recordedChoosers = [];
    await docxButton.click({ force: true });
    await docxButton.evaluate((el) => (el as HTMLButtonElement).click());
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.waitForTimeout(150);
    expect(recordedChoosers).toHaveLength(0);
    expect(uploadRequestCount).toBe(1);

    // Release the first upload and verify completion + native input clearing
    releaseFirstUpload.resolve();
    expect((await firstResponsePromise).status()).toBeLessThan(300);
    await expect(docxButton).toBeEnabled();
    await expect(page.locator('#global-status-banner[role=status]')).toContainText('same-file-reselect.docx');
    expect(await hiddenFileInput.evaluate((el) => (el as HTMLInputElement).value)).toBe('');

    // Same-file reselection: selecting the exact same synthetic file again must invoke the upload handler a second time
    await tabToButton('DOCX Yazması Yükle');
    const secondResponsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/projects/') && response.url().endsWith('/files') && response.request().method() === 'POST'
    );
    const secondChooser = await activateAndAssertSingleChooser('Enter');
    await secondChooser.setFiles({
      name: 'same-file-reselect.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: sameDocxBuffer,
    });

    expect((await secondResponsePromise).status()).toBeLessThan(300);
    expect(uploadRequestCount).toBe(2);
    await expect(page.locator('#global-status-banner[role=status]')).toContainText('same-file-reselect.docx');
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await hiddenFileInput.evaluate((el) => (el as HTMLInputElement).value)).toBe('');
    await page.unroute('**/api/projects/*/files');

    // Note on chooser cancellation: Playwright's FileChooser API only exposes setFiles(...) via CDP
    // DOM.setFileInputFiles and does not represent native OS file picker cancellation reliably.
    // Native OS chooser cancellation is therefore recorded as unverified rather than inventing a synthetic pass.
  } finally {
    page.off('filechooser', onFileChooser);
  }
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
  const apiHeaders = await getLocalApiHeaders(page);
  const projects = (await (await page.request.get('/api/projects', { headers: apiHeaders })).json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((p) => p.name === projectName)!;
  const planId = (await (await page.request.get(`/api/projects/${project.projectId}`, { headers: apiHeaders })).json()).issuePlans[0].planId as string;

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

  const transitions = (await (await page.request.get(`/api/issue-plans/${planId}/transitions`, { headers: apiHeaders })).json()).transitions;
  expect(transitions).toHaveLength(1);
  expect(transitions[0].transitionType).toBe('remove-section');
  expect(transitions[0].reason).toBe('İki bölüm tek dosya altında birleştirildi.');
});

test('persists archive file selection into layout workspace and resets cleanly across project switches', async ({ page }) => {
  await openSyntheticProject(page);

  // Select the second PDF in Dergi Arşivi and verify it persists into Mizanpaj Çalışma Alanı
  await openSection(page, /Dergi Arşivi/);
  await page.getByRole('button', { name: /G2-synthetic-proof-alternate\.pdf/ }).click();
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await page.getByRole('button', { name: /Kaynak PDF Provası/ }).click();

  const pdfSelect = page.getByLabel('Kaynak PDF dosyası seçin');
  await expect(pdfSelect).toBeVisible();
  const alternatePdfValue = await pdfSelect.inputValue();
  expect(alternatePdfValue).toBeTruthy();
  await expect(pdfSelect.locator(`option[value="${alternatePdfValue}"]`)).toHaveText('G2-synthetic-proof-alternate.pdf');
  await expect(page.locator('object[aria-label="Kaynak PDF Provası Görüntüleyici"]')).toHaveAttribute(
    'data',
    `/api/files/${encodeURIComponent(alternatePdfValue)}/download?inline=1`
  );
  await expect(page.locator('object[aria-label="Kaynak PDF Provası Görüntüleyici"] a')).toContainText(
    'G2-synthetic-proof-alternate.pdf'
  );

  // Switch to a single-IDML, zero-PDF project while staying on Mizanpaj Çalışma Alanı
  await page.getByLabel(projectSelect).selectOption({ label: '[G2 SYNTHETIC TEST] Legacy and ambiguous geometry' });
  await expect(page.getByText('Henüz yüklenmiş bir kaynak PDF provası yok.')).toBeVisible();
  await expect(page.locator('object[aria-label="Kaynak PDF Provası Görüntüleyici"]')).toHaveCount(0);

  // Verify the new project's single IDML file renders spreads and stories without blanking
  await page.getByRole('button', { name: 'Yaklaşık Yapısal IDML Önizlemesi' }).click();
  const idmlSelect = page.locator('#workspace-idml-select');
  await expect(idmlSelect).toHaveValue(/.+/);
  await expect(idmlSelect.locator('option')).toHaveCount(1);
  await expect(idmlSelect.locator('option').first()).toContainText('G2-synthetic-legacy-layout.idml');
  await expect(page.locator('#structural-spread-canvas')).toBeVisible();
  await expect(page.getByText(/Formalar \(Spreads: [1-9]/)).toBeVisible();
  await expect(page.getByText(/Arşivdeki Öyküler \([1-9]/)).toBeVisible();

  // Switch back to the first synthetic project and confirm spreads, stories, and PDF proof recover
  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await expect(idmlSelect.locator('option').first()).toContainText('G2-synthetic-layout.idml');
  await expect(page.locator('#structural-spread-canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: /Story Self="u310"/ })).toBeVisible();
  await page.getByRole('button', { name: /Kaynak PDF Provası \(2\)/ }).click();
  await expect(page.getByLabel('Kaynak PDF dosyası seçin')).toBeVisible();
  await expect(page.locator('object[aria-label="Kaynak PDF Provası Görüntüleyici"] a')).toContainText(
    'G2-synthetic-proof.pdf'
  );
});

test('switches between user-created two-project layouts with isolated spread, Story, and PDF identities', async ({ page }) => {
  const suffix = Date.now();
  const projectAName = `[Layout Switch E2E A] ${suffix}`;
  const projectBName = `[Layout Switch E2E B] ${suffix}`;

  const createSingleFileProject = async (
    name: string,
    idmlName: string,
    idmlVariant: 'two-stories-with-orphan' | 'threaded-story',
    pdfName: string
  ) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
    await page.getByLabel('Proje Çalışma Adı *').fill(name);
    await page.getByLabel('Dergi / Yayın Adı *').fill('Synthetic Switch Press');
    await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();

    const upload = async (fileName: string, buffer: Buffer) => {
      const chooserPromise = page.waitForEvent('filechooser');
      await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: fileName, mimeType: 'application/octet-stream', buffer });
      await expect(page.getByRole('status')).toContainText(fileName);
    };

    await upload(idmlName, await buildSyntheticIdmlBuffer(idmlVariant));
    await openSection(page, /Kontrol Merkezi/);
    await upload(pdfName, buildSampleSourceProofPdfBuffer());

    const apiHeaders = await getLocalApiHeaders(page);
    const projectsResponse = await page.request.get('/api/projects', { headers: apiHeaders });
    const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
    const created = projects.find((candidate) => candidate.name === name);
    expect(created).toBeTruthy();
    const snapshot = await (await page.request.get(`/api/projects/${created!.projectId}`, { headers: apiHeaders })).json();
    const idmlFile = snapshot.files.find((file: { kind: string }) => file.kind === 'idml') as { fileId: string; originalName: string };
    const pdfFile = snapshot.files.find((file: { kind: string }) => file.kind === 'pdf') as { fileId: string; originalName: string };
    const report = snapshot.idmlReports[idmlFile.fileId] as { spreads: Array<{ spreadId: string }>; stories: Array<{ storyId: string }> };
    return {
      projectId: created!.projectId,
      idmlFile,
      pdfFile,
      spreadId: report.spreads[0]!.spreadId,
      storyId: report.stories[0]!.storyId,
    };
  };

  const projectA = await createSingleFileProject(projectAName, 'switch-project-a.idml', 'two-stories-with-orphan', 'switch-project-a.pdf');
  const projectB = await createSingleFileProject(projectBName, 'switch-project-b.idml', 'threaded-story', 'switch-project-b.pdf');

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await openSection(page, /Mizanpaj Çalışma Alanı/);

  const idmlSelect = page.locator('#workspace-idml-select');
  await expect(idmlSelect).toHaveValue(projectA.idmlFile.fileId);
  await expect(page.getByRole('button', { name: new RegExp(`Forma ${projectA.spreadId}`) })).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`Story Self="${projectA.storyId}"`) })).toBeVisible();
  await expect(page.locator('#structural-spread-canvas')).toBeVisible();

  await page.getByRole('button', { name: 'Kaynak PDF Provası (1)' }).click();
  const pdfObject = page.locator('object[aria-label="Kaynak PDF Provası Görüntüleyici"]');
  await expect(pdfObject).toHaveAttribute('data', `/api/files/${encodeURIComponent(projectA.pdfFile.fileId)}/download?inline=1`);
  await expect(pdfObject.locator('a')).toHaveAttribute('href', `/api/files/${encodeURIComponent(projectA.pdfFile.fileId)}/download`);
  await expect(pdfObject.locator('a')).toContainText('Kaynak PDF Dosyasını İndir (switch-project-a.pdf)');

  // Switch directly to Project B while LayoutWorkspaceView remains open (still in source-pdf mode).
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(idmlSelect).toHaveValue(projectB.idmlFile.fileId);
  await expect(page.getByRole('button', { name: new RegExp(`Forma ${projectB.spreadId}`) })).toBeVisible();
  await expect(page.getByRole('button', { name: new RegExp(`Story Self="${projectB.storyId}"`) })).toBeVisible();
  await expect(pdfObject).toHaveAttribute('data', `/api/files/${encodeURIComponent(projectB.pdfFile.fileId)}/download?inline=1`);
  await expect(pdfObject.locator('a')).toHaveAttribute('href', `/api/files/${encodeURIComponent(projectB.pdfFile.fileId)}/download`);
  await expect(pdfObject.locator('a')).toContainText('Kaynak PDF Dosyasını İndir (switch-project-b.pdf)');

  await page.getByRole('button', { name: 'Yaklaşık Yapısal IDML Önizlemesi' }).click();
  await expect(page.locator('#structural-spread-canvas')).toBeVisible();

  // Verify download label also tracks PDF selection in multi-PDF projects.
  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await page.getByRole('button', { name: 'Kaynak PDF Provası (2)' }).click();
  const sourcePdfSelect = page.getByLabel('Kaynak PDF dosyası seçin');
  await sourcePdfSelect.selectOption({ label: 'G2-synthetic-proof-alternate.pdf' });
  const alternatePdfId = await sourcePdfSelect.inputValue();
  await expect(pdfObject).toHaveAttribute('data', `/api/files/${encodeURIComponent(alternatePdfId)}/download?inline=1`);
  await expect(pdfObject.locator('a')).toHaveAttribute('href', `/api/files/${encodeURIComponent(alternatePdfId)}/download`);
  await expect(pdfObject.locator('a')).toContainText('Kaynak PDF Dosyasını İndir (G2-synthetic-proof-alternate.pdf)');
});

test('hides the previous project snapshot while the newly selected project is loading', async ({ page }) => {
  await openSyntheticProject(page);
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  const oldStory = page.getByRole('button', { name: /Story Self="u310"/ });
  await expect(oldStory).toBeVisible();

  const projectBName = `[Snapshot Ownership B] ${Date.now()}`;
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill(projectBName);
  await page.getByLabel('Dergi / Yayın Adı *').fill('Snapshot Ownership Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  const projectsResponse = await page.request.get('/api/projects', { headers: await getLocalApiHeaders(page) });
  const projects = (await projectsResponse.json()).projects as Array<{ projectId: string; name: string }>;
  const projectB = projects.find((project) => project.name === projectBName);
  expect(projectB).toBeTruthy();
  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await expect(oldStory).toBeVisible();

  const captured = createDeferred<void>();
  const release = createDeferred<void>();
  await page.route(`**/api/projects/${projectB!.projectId}`, async (route) => {
    captured.resolve();
    await release.promise;
    await route.continue();
  });

  await page.getByLabel(projectSelect).selectOption(projectB!.projectId);
  await captured.promise;
  await expect(page.getByLabel(projectSelect)).toHaveValue(projectB!.projectId);
  await expect(oldStory).toHaveCount(0);
  await expect(page.locator('#workspace-idml-select option')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Düzenlenebilir sayı oluşturucu' })).toHaveCount(0);

  release.resolve();
  await openSection(page, /Kontrol Merkezi/);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(oldStory).toHaveCount(0);
  await page.unroute(`**/api/projects/${projectB!.projectId}`);

  await page.getByLabel(projectSelect).selectOption({ label: syntheticProject });
  await openSection(page, /Mizanpaj Çalışma Alanı/);
  await expect(oldStory).toBeVisible();
  const failedLoadCaptured = createDeferred<void>();
  const releaseFailedLoad = createDeferred<void>();
  await page.route(`**/api/projects/${projectB!.projectId}`, async (route) => {
    failedLoadCaptured.resolve();
    await releaseFailedLoad.promise;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Synthetic initial project load failure' }),
    });
  });

  await page.getByLabel(projectSelect).selectOption(projectB!.projectId);
  await failedLoadCaptured.promise;
  await expect(oldStory).toHaveCount(0);
  await expect(page.locator('#workspace-idml-select option')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Düzenlenebilir sayı oluşturucu' })).toHaveCount(0);
  releaseFailedLoad.resolve();
  await expect(page.getByRole('alert')).toContainText('Synthetic initial project load failure');
  await expect(oldStory).toHaveCount(0);
  await page.unroute(`**/api/projects/${projectB!.projectId}`);
});

test('isolates delayed upload and fixture continuations across A -> B and A -> B -> A while preserving original-project persistence', async ({ page }) => {
  const suffix = Date.now();
  const projectAName = `[Async Isolation A] ${suffix}`;
  const projectBName = `[Async Isolation B] ${suffix}`;

  const apiHeaders = await getLocalApiHeaders(page);
  const createCleanProject = async (name: string) => {
    const response = await page.request.post('/api/projects', {
      headers: apiHeaders,
      data: { name, publicationTitle: 'Async Isolation Press' },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).project as { projectId: string; name: string };
  };

  const projectA = await createCleanProject(projectAName);
  const projectB = await createCleanProject(projectBName);

  await page.goto('/');
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await loadDashboardFixture(page, 'threaded-story.idml');
  await expect(page.getByRole('cell', { name: 'threaded-story.idml' })).toBeVisible();

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName })).toBeVisible();

  // 1. Delayed upload SUCCESS in A released after switching to B
  const uploadSuccessCaptured = createDeferred<void>();
  const releaseUploadSuccess = createDeferred<void>();
  let unexpectedProjectARefreshes = 0;
  let watchUnexpectedProjectARefreshes = false;

  await page.route(`**/api/projects/${projectA.projectId}`, async (route) => {
    if (watchUnexpectedProjectARefreshes && route.request().method() === 'GET') {
      unexpectedProjectARefreshes += 1;
    }
    await route.continue();
  });

  await page.route(`**/api/projects/${projectA.projectId}/files`, async (route) => {
    const response = await route.fetch();
    uploadSuccessCaptured.resolve();
    await releaseUploadSuccess.promise;
    await route.fulfill({ response });
  });

  const uploadSuccessChooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Gerçek Dosya Yükle/ }).click();
  const uploadSuccessChooser = await uploadSuccessChooserPromise;
  await uploadSuccessChooser.setFiles({
    name: 'delayed-upload-a.idml',
    mimeType: 'application/octet-stream',
    buffer: await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
  });
  await uploadSuccessCaptured.promise;

  // Switch to B while A's upload HTTP response is held
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'threaded-story.idml' })).toBeVisible();

  // Release A's upload response and verify B stays completely uncontaminated
  watchUnexpectedProjectARefreshes = true;
  const uploadSuccessResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/projects/${projectA.projectId}/files`) && res.status() === 201
  );
  releaseUploadSuccess.resolve();
  await uploadSuccessResponse;
  await page.unroute(`**/api/projects/${projectA.projectId}/files`);

  // Yield a macrotask via a benign browser evaluation so any microtask continuations flush
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(unexpectedProjectARefreshes).toBe(0);
  await expect(page.getByLabel(projectSelect)).toHaveValue(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'delayed-upload-a.idml' })).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);

  // Confirm server persistence to Project A by switching back to A
  watchUnexpectedProjectARefreshes = false;
  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'delayed-upload-a.idml' })).toBeVisible();

  // 2. Delayed upload FAILURE in A released after switching to B
  const uploadFailCaptured = createDeferred<void>();
  const releaseUploadFail = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}/files`, async (route) => {
    const response = await route.fetch();
    uploadFailCaptured.resolve();
    await releaseUploadFail.promise;
    await route.fulfill({ response });
  });

  const uploadFailChooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Gerçek Dosya Yükle/ }).click();
  const uploadFailChooser = await uploadFailChooserPromise;
  await uploadFailChooser.setFiles({
    name: 'delayed-invalid-a.idml',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('not a valid zip archive'),
  });
  await uploadFailCaptured.promise;

  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();

  watchUnexpectedProjectARefreshes = true;
  const uploadFailResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/projects/${projectA.projectId}/files`) && res.status() >= 400
  );
  releaseUploadFail.resolve();
  await uploadFailResponse;
  await page.unroute(`**/api/projects/${projectA.projectId}/files`);

  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(unexpectedProjectARefreshes).toBe(0);
  await expect(page.getByLabel(projectSelect)).toHaveValue(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // 3. Delayed operation completion after A -> B -> A (first-session A must not hijack second-session A)
  watchUnexpectedProjectARefreshes = false;
  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName })).toBeVisible();

  const abaUploadCaptured = createDeferred<void>();
  const releaseAbaUpload = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}/files`, async (route) => {
    const response = await route.fetch();
    abaUploadCaptured.resolve();
    await releaseAbaUpload.promise;
    await route.fulfill({ response });
  });

  const abaUploadChooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Gerçek Dosya Yükle/ }).click();
  const abaUploadChooser = await abaUploadChooserPromise;
  await abaUploadChooser.setFiles({
    name: 'delayed-aba-a.pdf',
    mimeType: 'application/pdf',
    buffer: buildSampleSourceProofPdfBuffer(),
  });
  await abaUploadCaptured.promise;

  // Navigate A -> B -> A
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName })).toBeVisible();
  // Wait for second-session A snapshot (already contains persisted delayed-aba-a.pdf)
  await expect(page.getByRole('cell', { name: 'delayed-aba-a.pdf' })).toBeVisible();

  watchUnexpectedProjectARefreshes = true;
  const abaResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/projects/${projectA.projectId}/files`) && res.status() === 201
  );
  releaseAbaUpload.resolve();
  await abaResponse;
  await page.unroute(`**/api/projects/${projectA.projectId}/files`);

  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(unexpectedProjectARefreshes).toBe(0);
  // Obsolete first-session A banner must not appear in second-session A
  await expect(page.getByRole('status')).toHaveCount(0);

  // 4. Delayed fixture-loading SUCCESS and FAILURE in A released after switching to B
  watchUnexpectedProjectARefreshes = false;
  const fixtureSuccessCaptured = createDeferred<void>();
  const releaseFixtureSuccess = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}/fixtures`, async (route) => {
    const response = await route.fetch();
    fixtureSuccessCaptured.resolve();
    await releaseFixtureSuccess.promise;
    await route.fulfill({ response });
  });

  const fixtureCardSuccess = page.getByText(/simple-article\.docx \(/).locator('xpath=../..');
  await fixtureCardSuccess.getByRole('button', { name: 'Fikstürü Ayrıştır ve Test Et' }).click();
  await fixtureSuccessCaptured.promise;

  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();

  watchUnexpectedProjectARefreshes = true;
  const fixtureSuccessResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/projects/${projectA.projectId}/fixtures`) && res.status() === 201
  );
  releaseFixtureSuccess.resolve();
  await fixtureSuccessResponse;
  await page.unroute(`**/api/projects/${projectA.projectId}/fixtures`);

  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(unexpectedProjectARefreshes).toBe(0);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'simple-article.docx' })).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveCount(0);

  // Switch back to A and verify fixture persisted on server
  watchUnexpectedProjectARefreshes = false;
  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'simple-article.docx' })).toBeVisible();

  // Delayed fixture-loading FAILURE (xxe-attack.idml) in A released after switching to B
  const fixtureFailCaptured = createDeferred<void>();
  const releaseFixtureFail = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}/fixtures`, async (route) => {
    const response = await route.fetch();
    fixtureFailCaptured.resolve();
    await releaseFixtureFail.promise;
    await route.fulfill({ response });
  });

  const fixtureCardFail = page.getByText(/xxe-attack\.idml \(/).locator('xpath=../..');
  await fixtureCardFail.getByRole('button', { name: 'Fikstürü Ayrıştır ve Test Et' }).click();
  await fixtureFailCaptured.promise;

  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();

  watchUnexpectedProjectARefreshes = true;
  const fixtureFailResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/projects/${projectA.projectId}/fixtures`) && res.status() >= 400
  );
  releaseFixtureFail.resolve();
  await fixtureFailResponse;
  await page.unroute(`**/api/projects/${projectA.projectId}/fixtures`);

  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(unexpectedProjectARefreshes).toBe(0);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await page.unroute(`**/api/projects/${projectA.projectId}`);
});

test('isolates delayed snapshot success and failure races across A -> B and A -> B -> A', async ({ page }) => {
  const suffix = Date.now();
  const projectAName = `[Snapshot Race A] ${suffix}`;
  const projectBName = `[Snapshot Race B] ${suffix}`;

  const apiHeaders = await getLocalApiHeaders(page);
  const createProject = async (name: string) => {
    const response = await page.request.post('/api/projects', {
      headers: apiHeaders,
      data: { name, publicationTitle: 'Snapshot Race Press' },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).project as { projectId: string; name: string };
  };

  const projectA = await createProject(projectAName);
  const projectB = await createProject(projectBName);

  await page.goto('/');
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();

  // 1. Delayed A snapshot SUCCESS released after switching A -> B
  const snapSuccessCaptured = createDeferred<void>();
  const releaseSnapSuccess = createDeferred<void>();
  const snapSuccessHandlerFinished = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}`, async (route) => {
    try {
      const response = await route.fetch();
      snapSuccessCaptured.resolve();
      await releaseSnapSuccess.promise;
      await route.fulfill({ response });
    } catch {
      // Project switching intentionally aborts this client-owned read.
    } finally {
      snapSuccessHandlerFinished.resolve();
    }
  });

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await snapSuccessCaptured.promise;

  // Switch back to B while A's snapshot is still held
  const snapSuccessAborted = page.waitForEvent(
    'requestfailed',
    (request) => request.url().endsWith(`/api/projects/${projectA.projectId}`)
  );
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await snapSuccessAborted;
  releaseSnapSuccess.resolve();
  await snapSuccessHandlerFinished.promise;
  await page.unroute(`**/api/projects/${projectA.projectId}`);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await expect(page.getByLabel(projectSelect)).toHaveValue(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();

  // 2. Delayed A snapshot FAILURE released after switching A -> B
  const snapFailCaptured = createDeferred<void>();
  const releaseSnapFail = createDeferred<void>();
  const snapFailHandlerFinished = createDeferred<void>();
  await page.route(`**/api/projects/${projectA.projectId}`, async (route) => {
    try {
      snapFailCaptured.resolve();
      await releaseSnapFail.promise;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Synthetic delayed snapshot failure for A' }),
      });
    } catch {
      // Project switching intentionally aborts this client-owned read.
    } finally {
      snapFailHandlerFinished.resolve();
    }
  });

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await snapFailCaptured.promise;

  const snapFailAborted = page.waitForEvent(
    'requestfailed',
    (request) => request.url().endsWith(`/api/projects/${projectA.projectId}`)
  );
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await snapFailAborted;
  releaseSnapFail.resolve();
  await snapFailHandlerFinished.promise;
  await page.unroute(`**/api/projects/${projectA.projectId}`);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await expect(page.getByLabel(projectSelect)).toHaveValue(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // 3. Obsolete first-session A snapshot released after A -> B -> A
  const firstSnapCaptured = createDeferred<void>();
  const releaseFirstSnap = createDeferred<void>();
  const firstSnapHandlerFinished = createDeferred<void>();
  let snapCalls = 0;
  await page.route(`**/api/projects/${projectA.projectId}`, async (route) => {
    snapCalls += 1;
    if (snapCalls === 1) {
      try {
        const response = await route.fetch();
        const body = await response.json();
        body.project.name = `${projectAName} [STALE-FIRST-SESSION]`;
        firstSnapCaptured.resolve();
        await releaseFirstSnap.promise;
        await route.fulfill({ response, json: body });
      } catch {
        // The first A session is cancelled; only the later A session may publish.
      } finally {
        firstSnapHandlerFinished.resolve();
      }
      return;
    }
    await route.continue();
  });

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await firstSnapCaptured.promise;

  const firstSnapAborted = page.waitForEvent(
    'requestfailed',
    (request) => request.url().endsWith(`/api/projects/${projectA.projectId}`)
  );
  await page.getByLabel(projectSelect).selectOption(projectB.projectId);
  await expect(page.getByRole('heading', { name: projectBName })).toBeVisible();
  await firstSnapAborted;

  await page.getByLabel(projectSelect).selectOption(projectA.projectId);
  await expect(page.getByRole('heading', { name: projectAName, exact: true })).toBeVisible();

  releaseFirstSnap.resolve();
  await firstSnapHandlerFinished.promise;
  await page.unroute(`**/api/projects/${projectA.projectId}`);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await expect(page.getByRole('heading', { name: projectAName, exact: true })).toBeVisible();
});

async function buildMultiBlockSyntheticDocx(title: string, bodyParagraphCount: number): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const paragraphs: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${title}</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>${title} öne çıkan alıntı bloğu</w:t></w:r></w:p>`,
  ];
  for (let i = 1; i <= bodyParagraphCount; i += 1) {
    paragraphs.push(
      `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>${title} gövde paragraf ${i}: İstanbul ve Anadolu mimarisi üzerine notlar.</w:t></w:r></w:p>`
    );
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphs.join('\n    ')}
    <w:sectPr/>
  </w:body>
</w:document>`;
  zip.file('word/document.xml', documentXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('composes a populated multi-article 120+ block issue with article Story seeding, role mapping, pagination, and proposal digest', async ({ page }) => {
  const apiHeaders = await getLocalApiHeaders(page);
  const projectName = `[Multi-Article Composer E2E] ${Date.now()}`;
  const createRes = await page.request.post('/api/projects', {
    headers: apiHeaders,
    data: { name: projectName, publicationTitle: 'Synthetic Magazine Press' },
  });
  expect(createRes.status()).toBe(201);
  const { project } = (await createRes.json()) as { project: { projectId: string } };

  const uploadFile = async (filename: string, buffer: Buffer) => {
    const res = await page.request.post(`/api/projects/${project.projectId}/files`, {
      headers: apiHeaders,
      multipart: {
        file: {
          name: filename,
          mimeType: 'application/octet-stream',
          buffer,
        },
      },
    });
    expect(res.status()).toBe(201);
    return res.json();
  };

  await uploadFile('issue-three-stories.idml', await buildSyntheticIdmlBuffer('three-active-stories'));
  await uploadFile('kapak-dosyasi.docx', await buildMultiBlockSyntheticDocx('Kapak Dosyası Modernizm', 60));
  await uploadFile('kent-bellegi.docx', await buildMultiBlockSyntheticDocx('Kent Belleği Söyleşisi', 60));

  const snapshotRes = await page.request.get(`/api/projects/${project.projectId}`, {
    headers: apiHeaders,
  });
  expect(snapshotRes.status()).toBe(200);
  const snapshot = await snapshotRes.json();
  const idmlFile = snapshot.files.find((f: { kind: string }) => f.kind === 'idml');
  const idmlReport = snapshot.idmlReports[idmlFile.fileId];
  const editableStories = idmlReport.stories.filter(
    (s: { isActive: boolean; editSafety: string; unsupportedConstructs: string[] }) =>
      s.isActive && s.editSafety === 'safe-editable' && s.unsupportedConstructs.length === 0
  );
  expect(editableStories.length).toBeGreaterThanOrEqual(2);
  expect(snapshot.articles.length).toBe(2);

  // Seed plan with both articles and pre-seed article 1's targetStoryId
  const plan = snapshot.issuePlans[0];
  const fallbackArchetype = snapshot.archetypes?.[0]?.archetypeId ?? 'synthetic-source-grounded';
  const patchPlanRes = await page.request.patch(`/api/issue-plans/${plan.planId}`, {
    headers: apiHeaders,
    data: {
      expectedVersion: plan.version,
      articles: [
        {
          articleId: snapshot.articles[0].articleId,
          position: 1,
          sectionLabel: 'Dosya',
          archetypeCandidates: [fallbackArchetype],
          estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
          targetIssueFileId: idmlFile.fileId,
          targetStoryId: editableStories[0].storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
        {
          articleId: snapshot.articles[1].articleId,
          position: 2,
          sectionLabel: 'Söyleşi',
          archetypeCandidates: [fallbackArchetype],
          estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
          targetIssueFileId: idmlFile.fileId,
          targetStoryId: editableStories[1].storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
      ],
    },
  });
  expect(patchPlanRes.status(), await patchPlanRes.text()).toBe(200);

  await page.goto('/');
  await page.getByLabel(projectSelect).selectOption(project.projectId);
  await openSection(page, /Mizanpaj Çalışma Alanı/);

  const composer = page.getByRole('region', { name: 'Düzenlenebilir sayı oluşturucu' });
  await expect(composer).toBeVisible();
  await expect(composer).toContainText('Yaklaşık yapısal IDML · Adobe InDesign renderı değildir');
  await expect(composer).toContainText('Native InDesign: NOT TESTED');

  // Column 1: pagination on 62-block article (124 total blocks across 2 articles)
  await expect(composer).toContainText('50 / 62 blok gösteriliyor');
  await composer.getByRole('button', { name: 'Daha fazla yükle' }).click();
  await expect(composer).toContainText('62 / 62 blok gösteriliyor');

  // Column 1: role filter & Turkish search
  await composer.getByLabel('Rol filtresi').selectOption('pullQuote');
  await expect(composer).toContainText('1 / 1 blok gösteriliyor');
  await composer.getByLabel('Rol filtresi').selectOption('all');
  await composer.getByLabel('Blok ara').fill('istanbul');
  await expect(composer).toContainText('50 / 60 blok gösteriliyor');
  await composer.getByLabel('Blok ara').fill('');

  // Column 2: article 1 Story pre-seeded from plan + role-level style cards (3 roles, not 62 block selects)
  await expect(composer).toContainText('Plandan dolduruldu');
  await expect(composer).toContainText('Rol bazlı stil eşlemesi (3 benzersiz rol)');
  const art1Id = snapshot.articles[0].articleId;
  const art2Id = snapshot.articles[1].articleId;
  await expect(composer.locator(`#story-${art1Id}`)).toHaveValue(editableStories[0].storyId);

  const paragraphStyleId = idmlReport.styles.find((s: { kind: string }) => s.kind === 'paragraph').styleId;
  for (const role of ['headline', 'pullQuote', 'body']) {
    await composer.locator(`#style-${art1Id}-${role}`).selectOption(paragraphStyleId);
  }

  // Switch active article to article 2; article 1's Story must be excluded
  await composer.locator('#composer-current-article').selectOption(art2Id);
  await expect(composer.locator(`#story-${art2Id} option[value="${editableStories[0].storyId}"]`)).toHaveCount(0);
  await composer.locator(`#story-${art2Id}`).selectOption(editableStories[1].storyId);
  for (const role of ['headline', 'pullQuote', 'body']) {
    await composer.locator(`#style-${art2Id}-${role}`).selectOption(paragraphStyleId);
  }

  // Column 3: 2 / 2 hazır, collapsible block inspector expands on demand
  await expect(composer).toContainText('2 / 2 hazır');
  const expandBtn = composer.getByRole('button', { name: /Blokları genişlet \(62\)/ }).first();
  await expandBtn.click();
  await expect(composer.getByRole('button', { name: 'Blokları daralt' })).toBeVisible();
  await expect(composer).toContainText('50 / 62 blok');

  // Confirm proposal digest and submit composition
  const confirmCheckbox = composer.getByRole('checkbox', {
    name: /Yukarıdaki tüm kaynakları/,
  });
  await confirmCheckbox.check();
  await expect(composer).toContainText('Onaylanan teklif SHA-256:');

  if (process.env.CAPTURE_COMPOSER_SCREENSHOT) {
    await composer.screenshot({ path: '/tmp/composer-populated-ready.png' });
  }

  const composeBtn = composer.getByRole('button', { name: 'Tek sayı çıktısı oluştur' });
  await expect(composeBtn).toBeEnabled();
  await composeBtn.click();

  await expect(composer.getByRole('status')).toContainText('Sayı düzeyinde yapısal taslak ve QC tamamlandı');
  await expect(composer.getByRole('link', { name: 'Tek IDML çıktısını indir' })).toBeVisible();
  await expect(composer.getByRole('link', { name: 'Tek QC raporunu indir' })).toBeVisible();

  const axeAudit = await new AxeBuilder({ page })
    .include('[aria-label="Düzenlenebilir sayı oluşturucu"]')
    .analyze();
  expect(axeAudit.violations).toEqual([]);
});

test('mounted Composer isolates mapping state across plan, project, source, and delayed-signing transitions', async ({ page }) => {
  await page.goto('/');
  const contexts = [
    await createComposerContext(page, 'project-a'),
    await createComposerContext(page, 'project-b'),
  ];
  const html = await page.request.get('/');
  const token = (await html.text()).match(/<meta\s+name="folioweave-local-token"\s+content="([^"]+)"/i)?.[1] ?? '';
  expect(token).not.toBe('');
  await page.addInitScript(({ input }) => {
    window.__fwComposerHarnessInput = input;
    const gate = { holdNext: false, started: undefined as (() => void) | undefined, release: undefined as (() => void) | undefined };
    window.__fwComposerDigestGate = gate;
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    Object.defineProperty(crypto.subtle, 'digest', {
      configurable: true,
      value: async (...args: Parameters<SubtleCrypto['digest']>) => {
        if (gate.holdNext) {
          gate.holdNext = false;
          await new Promise<void>((resolve) => { gate.started = resolve; });
          await new Promise<void>((resolve) => { gate.release = resolve; });
        }
        return digest(...args);
      },
    });
  }, { input: { contexts } });
  await page.goto('/tests/e2e/composer-context-harness.html');
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:A:primary');
  const composer = page.getByRole('region', { name: 'Tek kaynak IDML içinde çoklu makale eşlemesi' });
  await expect(composer).toBeVisible();
  for (const context of contexts) {
    for (const article of context.articles) {
      await expect.poll(async () => page.request.get(
        `/api/projects/${context.projectId}/articles/${article.articleId}/compiled-manuscript`,
        { headers: { 'X-FolioWeave-Local-Token': token } },
      ).then((response) => response.status())).toBe(200);
    }
  }

  const firstContext = contexts[0]!;
  const firstArticleId = firstContext.articles[0]!.articleId;
  const characterStyle = firstContext.styles.find((style: { kind: string; name: string }) =>
    style.kind === 'character' && style.name !== '$ID/[No character style]');
  const paragraphStyle = firstContext.styles.find((style: { kind: string }) => style.kind === 'paragraph');
  expect(characterStyle).toBeTruthy();
  expect(paragraphStyle).toBeTruthy();
  const boldPalette = composer.locator('#issue-emphasis-direct-bold');
  await expect(boldPalette).toBeVisible();
  await boldPalette.selectOption(characterStyle!.styleId);
  await composer.locator('#issue-emphasis-direct-italic').selectOption(characterStyle!.styleId);
  const overrideToggle = composer.getByLabel('Bu makale için geçersiz kıl').first();
  await overrideToggle.check();
  const overrideSelect = composer.locator(`#override-direct-${firstArticleId}-bold`);
  await overrideSelect.selectOption(characterStyle!.styleId);

  for (const article of firstContext.articles) {
    await composer.locator('#composer-current-article').selectOption(article.articleId);
    const styleSelects = composer.locator(`select[id^="style-${article.articleId}-"]`);
    for (const styleSelect of await styleSelects.all()) {
      await styleSelect.selectOption(paragraphStyle!.styleId);
    }
  }
  const confirmCheckbox = composer.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ });
  await confirmCheckbox.check();
  await expect(composer).toContainText('Onaylanan teklif SHA-256:');
  await expect(page.getByTestId('harness-confirmed')).toHaveText('true');

  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'B'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:B:primary');
  const firstPlanBLayout = await page.evaluate(() =>
    window.__fwComposerHarness!.getEvents().find((event) =>
      event.kind === 'layout' && event.contextId === 'project-a:B:primary'));
  expect(firstPlanBLayout).toMatchObject({ paletteValue: '', composeDisabled: true });
  await expect(composer.locator('#issue-emphasis-direct-bold')).toHaveValue('');
  await expect(composer.getByText(/0 özel geçersiz kılma/)).toBeVisible();
  await expect(composer.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ })).not.toBeChecked();
  await expect(composer).not.toContainText('Onaylanan teklif SHA-256:');
  await expect(page.getByTestId('harness-confirmed')).toHaveText('false');

  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'A'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:A:primary');
  await expect(composer.locator('#issue-emphasis-direct-bold')).toHaveValue('');
  await expect(composer.getByRole('checkbox', { name: /Yukarıdaki tüm kaynakları/ })).not.toBeChecked();
  await expect(composer).not.toContainText('Onaylanan teklif SHA-256:');

  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'B'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:B:primary');
  await composer.locator('#issue-emphasis-direct-bold').selectOption(characterStyle!.styleId);
  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'A', 'alternate'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:A:alternate');
  const alternateSourceLayout = await page.evaluate(() =>
    window.__fwComposerHarness!.getEvents().find((event) =>
      event.kind === 'layout' && event.contextId === 'project-a:A:alternate'));
  expect(alternateSourceLayout).toMatchObject({ paletteValue: '', composeDisabled: true });
  await expect(composer.locator('#issue-emphasis-direct-bold')).toHaveValue('');

  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'A'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:A:primary');
  await composer.locator('#issue-emphasis-direct-bold').selectOption(characterStyle!.styleId);
  await page.evaluate(() => window.__fwComposerHarness!.transition('project-b', 'A'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-b:A:primary');
  const secondProjectLayout = await page.evaluate(() =>
    window.__fwComposerHarness!.getEvents().find((event) =>
      event.kind === 'layout' && event.contextId === 'project-b:A:primary'));
  expect(secondProjectLayout).toMatchObject({ paletteValue: '', composeDisabled: true });
  await expect(composer.locator('#issue-emphasis-direct-bold')).toHaveValue('');

  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'A'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:A:primary');
  await composer.locator('#issue-emphasis-direct-bold').selectOption(characterStyle!.styleId);
  await composer.locator('#issue-emphasis-direct-italic').selectOption(characterStyle!.styleId);
  for (const article of firstContext.articles) {
    await composer.locator('#composer-current-article').selectOption(article.articleId);
    const styleSelects = composer.locator(`select[id^="style-${article.articleId}-"]`);
    for (const styleSelect of await styleSelects.all()) {
      await styleSelect.selectOption(paragraphStyle!.styleId);
    }
  }
  await expect(composer).toContainText('2 / 2 hazır');
  await page.evaluate(() => {
    window.__fwComposerHarness!.clearEvents();
    window.__fwComposerDigestGate!.holdNext = true;
  });
  await confirmCheckbox.click();
  await page.waitForFunction(() => Boolean(window.__fwComposerDigestGate?.started));
  await page.evaluate(() => window.__fwComposerDigestGate!.started!());
  await page.evaluate(() => window.__fwComposerHarness!.transition('project-a', 'B'));
  await expect(page.getByTestId('harness-context')).toHaveText('project-a:B:primary');
  await page.waitForFunction(() => Boolean(window.__fwComposerDigestGate?.release));
  await page.evaluate(() => window.__fwComposerDigestGate!.release!());
  await expect(page.getByTestId('harness-confirmed')).toHaveText('false');
  const events = await page.evaluate(() => window.__fwComposerHarness!.getEvents());
  expect(events.some((event) => event.kind === 'confirmation' && event.confirmed === true)).toBe(false);
  expect(events.some((event) => event.kind === 'compose')).toBe(false);
  await expect(composer.getByRole('button', { name: 'Tek sayı çıktısı oluştur' })).toBeDisabled();
});

async function buildThousandBlockLongFirstParagraphDocxBuffer(): Promise<{
  buffer: Buffer;
  longFirstBlockText: string;
}> {
  const repeatedSegment =
    'İstanbul ve İzmir kent belleği üzerine uzun Türkçe mimarlık ve tipografi incelemesi; satır kırılımları korunarak tam metin okunabilir olmalıdır. ';
  const longFirstBlockText =
    `BAŞLANGIÇ-İŞARETİ ${repeatedSegment.repeat(4)}ORTA-İŞARETİ ${repeatedSegment.repeat(4)}SON-İŞARETİ`;
  expect(longFirstBlockText.length).toBeGreaterThan(600);

  const paragraphs: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${longFirstBlockText}</w:t></w:r></w:p>`,
  ];
  for (let index = 2; index <= 1000; index += 1) {
    paragraphs.push(
      `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Sentetik blok satırı #${index} — kaynak sırası doğrulaması.</w:t></w:r></w:p>`,
    );
  }

  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paragraphs.join('')}</w:body>
</w:document>`,
  );

  return {
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }),
    longFirstBlockText,
  };
}

test('composer keeps long source text reachable by keyboard and pointer across 1,000 blocks and article changes', async ({ page }) => {
  const projectName = `[Block Detail 1000-Block E2E] ${Date.now()}`;
  const { buffer: longArticle, longFirstBlockText } = await buildThousandBlockLongFirstParagraphDocxBuffer();

  await page.goto('/');
  await page.getByRole('button', { name: 'Yeni Yayın Projesi' }).click();
  await page.getByLabel('Proje Çalışma Adı *').fill(projectName);
  await page.getByLabel('Dergi / Yayın Adı *').fill('Synthetic Block Detail Press');
  await page.getByRole('button', { name: 'Projeyi Oluştur ve Geçiş Yap' }).click();
  await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

  const upload = async (file: { name: string; buffer: Buffer }) => {
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer });
    await expect(page.getByRole('status')).toContainText(file.name);
  };

  await upload({ name: 'block-detail-layout.idml', buffer: await buildSyntheticIdmlBuffer('threaded-story') });
  await openSection(page, /Kontrol Merkezi/);
  await upload({ name: 'block-detail-1000.docx', buffer: longArticle });
  await openSection(page, /Kontrol Merkezi/);
  await upload({ name: 'block-detail-short.docx', buffer: await buildSyntheticDocxBuffer('plain-article') });

  await openSection(page, /Sayı Planlayıcı/);
  const addButtons = page.getByRole('button', { name: 'Plana Ekle' });
  await expect(addButtons).toHaveCount(2);
  await addButtons.first().click();
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  const savePlanResponse = page.waitForResponse(
    (response) => response.url().includes('/api/issue-plans/') && response.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await savePlanResponse).status()).toBe(200);

  await openSection(page, /Mizanpaj Çalışma Alanı/);
  const composer = page.getByRole('region', { name: 'Düzenlenebilir sayı oluşturucu' });
  await expect(composer).toBeVisible();
  const blockList = composer.getByRole('region', { name: /filtrelenmiş kaynak blokları/ });
  await expect(blockList.locator('article')).toHaveCount(50);

  await composer.getByRole('button', { name: 'Tam metni incele — block-1', exact: true }).click();
  const detail = composer.getByTestId('selected-block-detail-scroll');
  await expect(detail).toContainText('BAŞLANGIÇ-İŞARETİ');
  await expect(detail).toContainText('ORTA-İŞARETİ');
  await expect(detail).toContainText('SON-İŞARETİ');
  expect((await detail.textContent())?.length).toBe(longFirstBlockText.length);
  expect(await detail.locator('p').textContent()).toBe(longFirstBlockText);
  expect(await detail.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

  await composer.getByRole('button', { name: 'Kapat' }).click();
  await expect(detail).toHaveCount(0);
  await composer.getByRole('button', { name: 'Tam metni incele — block-1', exact: true }).click();
  await expect(detail.locator('p')).toHaveText(longFirstBlockText);

  await detail.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(detail).toBeFocused();
  await expect(detail).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('PageDown');
  expect(await detail.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const detailBox = await detail.boundingBox();
  expect(detailBox).not.toBeNull();
  await detail.evaluate((element) => { element.scrollTop = 0; });
  await page.mouse.move(detailBox!.x + detailBox!.width / 2, detailBox!.y + detailBox!.height / 2);
  await page.mouse.wheel(0, 420);
  await expect.poll(() => detail.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await detail.focus();
  await page.keyboard.press('End');
  await expect.poll(() => detail.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true);

  const search = composer.getByLabel('Blok ara');
  await search.fill('block-995');
  await expect(detail).toHaveCount(0);
  await expect(blockList.locator('article')).toHaveCount(1);

  await search.fill('');
  await composer.getByRole('button', { name: 'Tam metni incele — block-1', exact: true }).click();
  await expect(detail).toContainText('SON-İŞARETİ');
  const secondArticle = composer.getByRole('checkbox', { name: /İstanbul kıyısında yeni eşikler/ });
  await secondArticle.check();
  await composer.getByLabel('Etkin makale').selectOption({ index: 1 });
  await expect(detail).toHaveCount(0);
  await expect(search).toHaveValue('');

  await composer.getByLabel('Etkin makale').selectOption({ index: 0 });
  await composer.getByRole('button', { name: 'Tam metni incele — block-1', exact: true }).click();
  await expect(detail).toContainText('BAŞLANGIÇ-İŞARETİ');
  const activeProject = page.getByLabel(projectSelect);
  await activeProject.selectOption({ label: syntheticProject });
  await activeProject.selectOption({ label: projectName });
  await expect(composer).toBeVisible();
  await expect(detail).toHaveCount(0);
});

test('shows source fingerprints only after opening source file details', async ({ page }) => {
  await openSyntheticProject(page);
  const details = page.getByText(/Kaynak dosya ayrıntıları/);
  const fingerprintColumn = page.getByRole('columnheader', { name: 'Boyut / SHA-256' });
  await expect(details).toBeVisible();
  await expect(fingerprintColumn).toBeHidden();
  await details.focus();
  await page.keyboard.press('Enter');
  await expect(fingerprintColumn).toBeVisible();
});

test('rejects a mismatched preview digest and accepts the next matching preview', async ({ page }) => {
  await page.goto('/');
  const { projectId } = await createComposerContext(page, 'preview-digest');
  await page.reload();
  await page.getByLabel(projectSelect).selectOption(projectId);
  await openSection(page, /Sayı Planlayıcı/);
  await page.route('**/issue-plans/optimize-preview', async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const preview = await response.json();
    expect(preview.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    await route.fulfill({ response, json: { ...preview, inputDigest: '0'.repeat(64) } });
  }, { times: 1 });
  const preview = page.getByRole('button', { name: 'Bütçe ve Yerleşim Önizle' });
  const review = page.getByRole('button', { name: 'Adayları İncele ve Aktar' });
  await preview.click();
  await expect(page.getByText(/Önizleme bu taslakla eşleşmiyor/)).toBeVisible({ timeout: 4000 });
  await expect(review).toHaveCount(0);
  await preview.click();
  await expect(review).toBeEnabled();
  await expect(page.getByText(/Önizleme bu taslakla eşleşmiyor/)).toHaveCount(0);
});

test('approved plan explains ordinary save refusal and blocks incompatible candidates without changing the plan', async ({ page }) => {
  await page.goto('/');
  const headers = await getLocalApiHeaders(page);
  const { projectId, planA } = await createComposerContext(page, 'approved-plan');
  const url = `/api/issue-plans/${planA.planId}`;
  const approval = await page.request.patch(url, {
    headers, data: { expectedVersion: planA.version, status: 'approved' },
  });
  expect(approval.status()).toBe(200);
  const saved: VersionedIssuePlan = (await approval.json()).plan;
  expect(saved.status).toBe('approved');

  await page.reload();
  await page.getByLabel(projectSelect).selectOption(projectId);
  await openSection(page, /Sayı Planlayıcı/);
  const label = page.getByLabel('Bölüm etiketi sıra 1', { exact: true });
  const discard = page.getByRole('button', { name: 'Taslağı bırak' });
  let patchCount = 0;
  page.on('request', (request) => {
    if (request.url().endsWith(url) && request.method() === 'PATCH') patchCount++;
  });
  await expect(label).toHaveValue(saved.articles[0].sectionLabel);
  await label.fill('Özel bölüm');
  const pending = page.waitForResponse((res) => res.url().endsWith(url) && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  const refusal = await pending;
  expect(refusal.request().postDataJSON().status).toBe('approved');
  expect(refusal.status()).toBe(422);
  const code = 'APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE';
  expect((await refusal.json()).error).toBe(code);
  const alert = page.getByRole('alert').filter({ hasText: 'Plan onaylı' });
  await expect(alert).toContainText('Taslağı bırak');
  await expect(alert).toContainText('bölüm');
  await expect(page.getByText(code, { exact: false })).toHaveCount(0);
  await expect(label).toHaveValue('Özel bölüm');
  await discard.click();
  await expect(alert).toHaveCount(0);
  await expect(label).toHaveValue(saved.articles[0].sectionLabel);

  await page.getByRole('button', { name: 'Bütçe ve Yerleşim Önizle' }).click();
  await page.getByRole('button', { name: 'Adayları İncele ve Aktar' }).click();
  const drawer = page.getByRole('dialog', { name: 'Aday Planları İncele ve Yerel Taslağa Aktar' });
  await drawer.getByRole('button', { name: /primary-balanced/ }).click();
  await drawer.getByRole('button', { name: 'Sonraki Adım' }).click();
  await expect(drawer.getByRole('alert')).toContainText('Plan onaylı');
  await drawer.getByRole('button', { name: 'Sonraki Adım' }).click();
  await drawer.getByRole('checkbox').check();
  await expect(drawer.getByRole('button', { name: 'Adayı Taslağa Aktar' })).toBeDisabled();
  await expect(drawer.getByRole('alert')).toBeVisible();
  await drawer.getByRole('button', { name: 'İptal' }).click();
  await expect(discard).toHaveCount(0);
  expect(patchCount).toBe(1);
  const current = await page.request.get(`/api/projects/${projectId}`, { headers });
  expect((await current.json()).issuePlans[0]).toEqual(saved);
});

test('guides candidate review through 3-step drawer, enforces heuristic acknowledgment & drift gates, preserves unlocked IDML bindings on staging, and saves via versioned PATCH', async ({ page }) => {
  const projectName = `[Candidate Review Drawer E2E] ${Date.now()}`;
  await createSectionConstraintProject(page, projectName);

  // Upload a second article and an IDML layout so we can verify unlocked story binding preservation
  await openSection(page, /Kontrol Merkezi/);
  const uploadFile = async (name: string, buffer: Buffer) => {
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByText('Gerçek Dosya Yükle (.idml, .docx, .pdf)').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name, mimeType: 'application/octet-stream', buffer });
    await expect(page.getByRole('status')).toContainText(name);
  };
  await uploadFile('drawer-second.docx', await buildSyntheticDocxBuffer('simple-article'));
  await uploadFile('drawer-layout.idml', await buildSyntheticIdmlBuffer('threaded-story'));

  await openSection(page, /Sayı Planlayıcı/);
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Plana Ekle' }).first().click();
  await page.getByRole('button', { name: 'Bölüm kısıtı ekle' }).click();
  const secId = await page.getByLabel('Bölüm kimliği sıra 1').locator('option').nth(1).getAttribute('value');
  expect(secId).toBeTruthy();
  await page.getByLabel('Bölüm kimliği sıra 1').selectOption(secId!);
  await page.getByLabel('Bölüm kimliği sıra 2').selectOption(secId!);

  // Bind unlocked article #1 to an active safe-editable IDML story
  const bindingSelect1 = page.getByLabel('Hedef IDML öykü bağlantısı sıra 1');
  const safeStoryOptionValue = await bindingSelect1
    .locator('option', { hasText: 'Aktif · Güvenli' })
    .first()
    .getAttribute('value');
  expect(safeStoryOptionValue).toBeTruthy();
  await bindingSelect1.selectOption(safeStoryOptionValue!);
  await expect(bindingSelect1).toHaveValue(safeStoryOptionValue!);

  // Save baseline plan v2
  const apiHeaders = await getLocalApiHeaders(page);
  const projects = (await (await page.request.get('/api/projects', { headers: apiHeaders })).json()).projects as Array<{ projectId: string; name: string }>;
  const project = projects.find((p) => p.name === projectName)!;
  const planId = (await (await page.request.get(`/api/projects/${project.projectId}`, { headers: apiHeaders })).json()).issuePlans[0].planId as string;

  const initialSave = page.waitForResponse((res) => res.url().endsWith(`/api/issue-plans/${planId}`) && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await initialSave).status()).toBe(200);

  // Run dry-run optimize preview
  const previewResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/issue-plans/optimize-preview') && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Bütçe ve Yerleşim Önizle' }).click();
  const previewResponse = await previewResponsePromise;
  expect(previewResponse.status()).toBe(200);
  const previewJson = await previewResponse.json();
  expect(previewJson.inputDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(previewJson.humanApprovalRequired).toBe(true);

  // Compact summary bar shows candidate count, section count, and drawer trigger
  const previewRegion = page.locator('[aria-labelledby="optimization-preview-heading"]');
  await expect(previewRegion).toBeVisible();
  await expect(previewRegion).toContainText('aday plan');
  await expect(previewRegion).toContainText('bölüm özeti');
  await expect(previewRegion).toContainText('heuristic-unmeasured');
  await expect(previewRegion).toContainText('nativeLayoutVerified: false');
  await expect(previewRegion).toContainText('humanApprovalRequired: true');

  // Open guided review drawer and verify Escape closes it cleanly
  await previewRegion.getByRole('button', { name: 'Adayları İncele ve Aktar' }).click();
  const drawer = page.getByRole('dialog', { name: 'Aday Planları İncele ve Yerel Taslağa Aktar' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  // Re-open drawer for full 3-step guided review
  await previewRegion.getByRole('button', { name: 'Adayları İncele ve Aktar' }).click();
  await expect(drawer).toBeVisible();

  // Step 1: candidates, section summary table, and placements table
  await expect(drawer).toContainText('heuristic-unmeasured');
  await expect(drawer).toContainText('nativeLayoutVerified: false');
  await expect(drawer).toContainText('humanApprovalRequired: true');
  await expect(drawer.getByRole('table').first()).toBeVisible();
  await drawer.getByRole('button', { name: /compact-minimum-pages/ }).click();

  // Accessibility scan on open drawer
  const axeResults = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(axeResults.violations).toEqual([]);

  // Step 2: deferral impact, section compatibility, and preserved IDML story binding
  await drawer.getByRole('button', { name: 'Sonraki Adım' }).click();
  await expect(drawer).toContainText('Ertelenen Makaleler (0)');
  await expect(drawer).toContainText('Tüm kalıcı bölüm kısıtları uyumlu');
  await expect(drawer).toContainText('Korunacak IDML Öykü Bağlantıları (1)');
  await expect(drawer).toContainText('korunacak');

  // Step 3: staging disabled until heuristic acknowledgment checkbox is checked
  await drawer.getByRole('button', { name: 'Sonraki Adım' }).click();
  const stageButton = drawer.getByRole('button', { name: 'Adayı Taslağa Aktar' });
  await expect(stageButton).toBeDisabled();

  // Track PATCH requests to ensure staging NEVER persists
  let patchCountDuringStage = 0;
  const onRequest = (req: { method: () => string; url: () => string }) => {
    if (req.method() === 'PATCH' && req.url().includes(`/api/issue-plans/${planId}`)) {
      patchCountDuringStage += 1;
    }
  };
  page.on('request', onRequest);

  await drawer.getByRole('checkbox').check();
  await expect(stageButton).toBeEnabled();
  await stageButton.click();
  await expect(drawer).toHaveCount(0);
  page.off('request', onRequest);
  expect(patchCountDuringStage).toBe(0);

  // Verify transient staging notice, hasUnsavedPlanChanges ("Taslağı bırak"), and preserved unlocked binding
  const stagedBanner = page.getByRole('status').filter({ hasText: 'Yerel Taslağa Aktarılan Aday:' });
  await expect(stagedBanner).toBeVisible();
  await expect(stagedBanner).toContainText('compact-minimum-pages');
  await expect(stagedBanner).toContainText('heuristic-unmeasured');
  await expect(stagedBanner).toContainText('nativeLayoutVerified: false');
  await expect(stagedBanner).toContainText('humanApprovalRequired: true');
  await expect(page.getByRole('button', { name: 'Taslağı bırak' })).toBeVisible();
  await expect(page.getByLabel('Hedef IDML öykü bağlantısı sıra 1')).toHaveValue(safeStoryOptionValue!);

  // Re-opening drawer on the now-drifted draft blocks staging until preview is refreshed
  await previewRegion.getByRole('button', { name: 'Adayları İncele ve Aktar' }).click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('alert')).toContainText('Önizleme güncel değil');
  await drawer.getByRole('button', { name: /3\. Sezgisel Onay ve Aktarım/ }).click();
  await drawer.getByRole('checkbox').check();
  await expect(drawer.getByRole('button', { name: 'Adayı Taslağa Aktar' })).toBeDisabled();
  await drawer.getByRole('button', { name: 'İptal' }).click();
  await expect(drawer).toHaveCount(0);

  // Explicitly save staged draft via "Doğrula ve Kaydet" and verify transient notice clears
  const finalSave = page.waitForResponse((res) => res.url().endsWith(`/api/issue-plans/${planId}`) && res.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Doğrula ve Kaydet/ }).click();
  expect((await finalSave).status()).toBe(200);
  await expect(stagedBanner).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Sayı planı doğrulandı' })).toBeVisible();
});
