import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Express } from 'express';
import JSZip from 'jszip';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  buildTurkishMultiPageSyntheticPair,
} from '../packages/fixtures/src/index.ts';
import {
  CompositionProfileCatalogItemSchema,
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IdmlInspectionReport,
  type IdmlTextFrameRecord,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../packages/contracts/src/index.ts';
import { DEFAULT_TURKISH_TYPOGRAPHY_LOCK } from '../packages/story-flow/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { createAppServer } from '../server.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  listCompositionProfiles,
  OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
  OVERFLOW_SAFE_V1_PROFILE_REF,
  resolveIdmlDerivedTypography,
} from '../src/server/overflow-composition-profile.ts';
import {
  buildIssueCompositionProposal,
  createSignedIssueCompositionRequest,
  evaluateArticleReadiness,
  evaluateOverflowPreflight,
  summarizeArticleRoles,
  type ComposerArticleMappings,
} from '../src/components/composerModel.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

interface IdmlPatchOptions {
  pointSize?: number;
  leading?: string | number;
  gutterPt?: number;
  columnCount?: number;
}

const tokensByOrigin = new Map<string, string>();
const rawFetch = globalThis.fetch;

function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
  const token = tokensByOrigin.get(url.origin);
  if (!token) return rawFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has('X-FolioWeave-Local-Token')) headers.set('X-FolioWeave-Local-Token', token);
  return rawFetch(input, { ...init, headers });
}

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByOrigin.set(baseUrl, String(app.locals.localApiToken));
  return { server, baseUrl };
}

function patchStylesXml(stylesXml: string, options: IdmlPatchOptions): string {
  let next = stylesXml;
  if (options.pointSize !== undefined) {
    next = next.replace(/PointSize="[^"]*"/g, `PointSize="${options.pointSize}"`);
  }
  if (options.leading === undefined) return next;
  if (next.includes('<Leading')) {
    return next.replace(/<Leading[^>]*>[^<]*<\/Leading>/g, `<Leading type="unit">${options.leading}</Leading>`);
  }
  return next.replace(
    /(<ParagraphStyle\b[^>]*Name="Body"[^>]*>)/,
    `$1<Properties><Leading type="unit">${options.leading}</Leading></Properties>`,
  );
}

function patchExistingTextFramePreference(spreadXml: string, options: IdmlPatchOptions): string {
  let next = spreadXml;
  if (options.columnCount !== undefined) {
    next = next.replace(/TextColumnCount="[^"]*"/g, `TextColumnCount="${options.columnCount}"`);
  }
  if (options.gutterPt === undefined) return next;
  if (next.includes('TextColumnGutter="')) {
    return next.replace(/TextColumnGutter="[^"]*"/g, `TextColumnGutter="${options.gutterPt}"`);
  }
  return next.replace(/<TextFramePreference\b/g, `<TextFramePreference TextColumnGutter="${options.gutterPt}"`);
}

function patchSpreadXml(spreadXml: string, options: IdmlPatchOptions): string {
  if (spreadXml.includes('<TextFramePreference')) {
    return patchExistingTextFramePreference(spreadXml, options);
  }
  if (!spreadXml.includes('<TextFrame ')) return spreadXml;
  const attrs = [
    options.columnCount !== undefined ? `TextColumnCount="${options.columnCount}"` : 'TextColumnCount="2"',
    options.gutterPt !== undefined ? `TextColumnGutter="${options.gutterPt}"` : '',
  ].filter(Boolean).join(' ');
  return spreadXml.replace(/(<TextFrame\b[^>]*>)/g, `$1<TextFramePreference ${attrs} />`);
}

async function patchIdmlStylesAndGutter(idmlBuffer: Buffer, options: IdmlPatchOptions): Promise<Buffer> {
  const zip = await JSZip.loadAsync(idmlBuffer);
  const stylesEntry = zip.file('Resources/Styles.xml');
  if (stylesEntry) {
    zip.file('Resources/Styles.xml', patchStylesXml(await stylesEntry.async('string'), options));
  }
  if (options.gutterPt === undefined && options.columnCount === undefined) {
    return zip.generateAsync({ type: 'nodebuffer' });
  }
  const spreadEntries = Object.keys(zip.files).filter((name) => name.startsWith('Spreads/') && name.endsWith('.xml'));
  for (const entryName of spreadEntries) {
    const spreadXml = await zip.file(entryName)!.async('string');
    zip.file(entryName, patchSpreadXml(spreadXml, options));
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildLongTurkishDocx(label: string, paragraphCount = 24): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('plain-article');
  const zip = await JSZip.loadAsync(base);
  const bodyParagraphs = Array.from({ length: paragraphCount }, (_, index) =>
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${label} — Paragraf ${index + 1}: İstanbul kıyısında yeni eşikler, çağdaş dergi tipografisi, şölen ve ışıkla işlenen sütun akışı için uzun deneme metni.</w:t></w:r></w:p>`,
  ).join('');
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${label} Başlığı</w:t></w:r></w:p>
    ${bodyParagraphs}
  </w:body>
</w:document>`;
  zip.file('word/document.xml', documentXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildDocxWithEndnote(): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('plain-article');
  const zip = await JSZip.loadAsync(base);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Sonnotlu Makale</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Metin içinde sonnot referansı bulunur.</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>
  </w:body>
</w:document>`;
  const endnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="1"><w:p><w:r><w:t>Bu bir sonnottur.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`;
  zip.file('word/document.xml', documentXml);
  zip.file('word/endnotes.xml', endnotesXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function setupTestApp(t: TestContext, prefix: string, projectName: string, publicationTitle: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: projectName, publicationTitle });
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore: new LocalArtifactStore(path.join(root, 'artifacts')),
    jobStore: new NativeJobStore(path.join(root, 'jobs')),
    approvalStore: new LocalApprovalStore(path.join(root, 'approvals.json')),
    dataRoot,
  });
  const { server, baseUrl } = await listen(app);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
  });
  return { repository, project, baseUrl };
}

function buildPlanArticleSlot(
  articleId: string,
  position: number,
  sectionLabel: string,
  targetIssueFileId: string,
  targetStoryId: string,
) {
  return {
    articleId,
    position,
    sectionLabel,
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' as const },
    targetIssueFileId,
    targetStoryId,
    bindingStatus: 'confirmed' as const,
    locked: false,
    reviewRequired: false,
  };
}

function buildComposeArticlePayload(input: {
  article: StructuredArticle;
  file: UploadedFileRecord;
  targetStoryId: string;
  lossReportDigest: string;
  bodyStyleId: string;
  headingStyleId?: string;
}) {
  const { article, file, targetStoryId, lossReportDigest, bodyStyleId, headingStyleId = bodyStyleId } = input;
  return {
    articleId: article.articleId,
    docxFileId: file.fileId,
    docxSha256: file.sha256,
    targetStoryId,
    lossReportDigest,
    roleStyleMappings: [...new Set(article.segments.map((s) => s.role))].map((role) => ({
      role,
      paragraphStyleId: role === 'headline' ? headingStyleId : bodyStyleId,
    })),
    blocks: article.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex,
      role: segment.role,
      preservationStatus: segment.preservationStatus,
    })),
  };
}

async function computeArticleLossDigest(article: StructuredArticle, file: UploadedFileRecord, buffer: Buffer, fileName: string) {
  const compiled = await compileDocxFidelity(buffer, {
    articleId: article.articleId,
    sourceFileId: file.fileId,
    fileName,
  });
  return computeDocxLossReportDigest(compiled.lossReport);
}

async function postSignedCompose(baseUrl: string, planId: string, unsigned: Record<string, unknown>) {
  const proposalDigest = await digestIssueCompositionProposal(unsigned as Parameters<typeof digestIssueCompositionProposal>[0]);
  return apiFetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(planId)}/compose-idml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ ...unsigned, proposalDigest }),
  });
}

function resolveBodyAndHeadingStyles(report: IdmlInspectionReport) {
  const paragraphStyles = report.styles.filter((s) => s.kind === 'paragraph');
  const bodyStyleId = paragraphStyles.find((s) => /body|govde/i.test(s.name))?.styleId ?? paragraphStyles[0]!.styleId;
  const headingStyleId = paragraphStyles.find((s) => /head|baslik/i.test(s.name))?.styleId ?? bodyStyleId;
  return { bodyStyleId, headingStyleId };
}

function assertStructuralQcPassed(result: {
  composition: { nativeLayoutVerified: boolean; qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string } };
  qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string };
}) {
  const qc = result.qcReport ?? result.composition.qcReport;
  if (!qc) {
    assert.equal(result.composition.nativeLayoutVerified, false);
    return;
  }
  assert.equal(qc.status, 'passed');
  assert.equal(qc.nativeLayoutVerified, false);
  assert.equal(qc.overset, 'not-measured');
}

function assertReciprocalFrameThread(frames: readonly IdmlTextFrameRecord[]) {
  assert.ok(frames.length >= 2);
  for (let i = 0; i < frames.length; i++) {
    const prevExpected = i > 0 ? frames[i - 1]!.frameId : null;
    const nextExpected = i < frames.length - 1 ? frames[i + 1]!.frameId : null;
    if (prevExpected) assert.equal(frames[i]!.previousFrameId, prevExpected);
    if (nextExpected) assert.equal(frames[i]!.nextFrameId, nextExpected);
  }
}

function assertUniqueIdmlIds(report: IdmlInspectionReport) {
  const spreadIds = report.spreads.map((s) => s.spreadId);
  assert.equal(new Set(spreadIds).size, spreadIds.length, 'Spread IDs must be unique');
  const pageIds = report.spreads.flatMap((s) => s.pages.map((p) => p.pageId));
  assert.equal(new Set(pageIds).size, pageIds.length, 'Page IDs must be unique');
  const frameIds = report.textFrames.map((f) => f.frameId);
  assert.equal(new Set(frameIds).size, frameIds.length, 'TextFrame IDs must be unique');
}

test('GET /api/composition-profiles returns canonical v1 and v2 profiles accepted by issue plan endpoints', async (t) => {
  const { repository, project, baseUrl } = await setupTestApp(t, 'folioweave-profile-discovery-', 'Profile Discovery', 'Profil Dergisi');
  const profilesResponse = await apiFetch(`${baseUrl}/api/composition-profiles`);
  assert.equal(profilesResponse.status, 200);
  assert.equal(profilesResponse.headers.get('cache-control'), 'no-store');
  const payload = await profilesResponse.json() as { profiles: unknown[] };
  assert.equal(payload.profiles.length, 2);

  const parsed = payload.profiles.map((item) => CompositionProfileCatalogItemSchema.parse(item));
  const v1 = parsed.find((item) => item.profileRef.profileId === 'overflow-safe-v1')!;
  const v2 = parsed.find((item) => item.profileRef.profileId === 'overflow-safe-idml-derived-v2')!;
  assert.deepEqual(v1.profileRef, OVERFLOW_SAFE_V1_PROFILE_REF);
  assert.deepEqual(v2.profileRef, OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF);
  assert.equal(v1.supportsMultiArticleIssue, false);
  assert.equal(v1.supportsMultiFrameSource, false);
  assert.equal(v2.supportsMultiArticleIssue, true);
  assert.equal(v2.supportsMultiFrameSource, true);
  assert.equal(v2.typographySource, 'idml-derived');

  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const patchOk = await apiFetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ expectedVersion: plan.version, compositionProfileRef: v2.profileRef }),
  });
  assert.equal(patchOk.status, 200, await patchOk.clone().text());
  const patched = await patchOk.json() as { plan: { compositionProfileRef?: unknown; version: number } };
  assert.deepEqual(patched.plan.compositionProfileRef, v2.profileRef);

  const patchBad = await apiFetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: patched.plan.version,
      compositionProfileRef: { ...v2.profileRef, profileContentSha256: '0'.repeat(64) },
    }),
  });
  assert.equal(patchBad.status, 422);

  const createOk = await apiFetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      projectId: project.projectId,
      issueTitle: 'Sayı 2 (v2)',
      issueNumber: '2',
      targetPageBudget: 16,
      compositionProfileRef: v2.profileRef,
    }),
  });
  assert.equal(createOk.status, 201, await createOk.clone().text());
  const created = await createOk.json() as { plan: { compositionProfileRef?: unknown } };
  assert.deepEqual(created.plan.compositionProfileRef, v2.profileRef);
});

test('inspectIdmlBuffer extracts TextColumnGutter and resolveIdmlDerivedTypography derives metrics or falls back with warnings', async () => {
  const baseIdml = await buildSyntheticIdmlBuffer('threaded-story');
  const styledIdml = await patchIdmlStylesAndGutter(baseIdml, { pointSize: 11.5, leading: 15.5, columnCount: 2, gutterPt: 16 });
  const styledReport = await inspectIdmlBuffer(styledIdml, { fileId: 'file-styled', fileName: 'styled-threaded.idml' });
  const activeFrames = styledReport.textFrames.filter((f) => f.isVisible && f.spreadType === 'document-spread');
  assert.ok(activeFrames.length >= 2);
  assert.equal(activeFrames[0]!.columnGutterPt, 16);
  assert.equal(activeFrames[0]!.columnCount, 2);

  const bodyStyle = styledReport.styles.find((s) => s.kind === 'paragraph' && s.name === 'Body')
    ?? styledReport.styles.find((s) => s.kind === 'paragraph')!;
  const derived = resolveIdmlDerivedTypography({
    report: styledReport,
    articleItem: {
      articleId: 'art-1',
      docxFileId: 'file-1',
      docxSha256: 'a'.repeat(64),
      targetStoryId: activeFrames[0]!.parentStoryId ?? 'u500',
      roleStyleMappings: [{ role: 'body', paragraphStyleId: bodyStyle.styleId }],
      blocks: [],
    },
    orderedFrames: activeFrames,
    templatePageBounds: styledReport.spreads[0]!.pages[0]!.rawBounds!,
    templateFrameBounds: activeFrames[0]!.bounds!,
  });
  assert.equal(derived.typography.fontSizePt, 11.5);
  assert.equal(derived.typography.leadingPt, 15.5);
  assert.equal(derived.frameColumnGuttersPt[0], 16);
  assert.equal(derived.warnings.length, 0);

  const fallbackIdml = await patchIdmlStylesAndGutter(baseIdml, { leading: 'Auto', columnCount: 2 });
  const fallbackReport = await inspectIdmlBuffer(fallbackIdml, { fileId: 'file-fallback', fileName: 'fallback-threaded.idml' });
  const fallbackFrames = fallbackReport.textFrames.filter((f) => f.isVisible && f.spreadType === 'document-spread');
  const fallbackDerived = resolveIdmlDerivedTypography({
    report: fallbackReport,
    articleItem: {
      articleId: 'art-2',
      docxFileId: 'file-2',
      docxSha256: 'b'.repeat(64),
      targetStoryId: fallbackFrames[0]!.parentStoryId ?? 'u500',
      roleStyleMappings: [{ role: 'body', paragraphStyleId: 'ParagraphStyle/NonExistent' }],
      blocks: [],
    },
    orderedFrames: fallbackFrames,
    templatePageBounds: fallbackReport.spreads[0]!.pages[0]!.rawBounds!,
    templateFrameBounds: fallbackFrames[0]!.bounds!,
  });
  assert.equal(fallbackDerived.typography.fontSizePt, DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt);
  assert.equal(fallbackDerived.typography.leadingPt, DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt);
  assert.equal(fallbackDerived.frameColumnGuttersPt[0], 12);
  assert.ok(fallbackDerived.warnings.length >= 2);
});

test('overflow-safe-idml-derived-v2 composes pre-threaded multi-frame story with reciprocal links', async (t) => {
  const { repository, project, baseUrl } = await setupTestApp(t, 'folioweave-v2-threaded-', 'V2 Threaded', 'Taşma Dergisi');
  const threadedIdml = await patchIdmlStylesAndGutter(await buildSyntheticIdmlBuffer('threaded-story'), {
    pointSize: 10.5,
    leading: 14,
    columnCount: 2,
    gutterPt: 14,
  });
  const importedThreaded = await repository.ingestBuffer(project.projectId, 'threaded.idml', threadedIdml, false);
  const threadedStory = importedThreaded.idmlReport!.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const longDocx = await buildLongTurkishDocx('Çok Çerçeveli Makale', 28);
  const importedLong = await repository.ingestBuffer(project.projectId, 'long-article.docx', longDocx, false);
  const longLossDigest = await computeArticleLossDigest(importedLong.article!, importedLong.file, longDocx, 'long-article.docx');

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const bindRes = await apiFetch(`${baseUrl}/api/issue-plans/${initialPlan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: initialPlan.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [buildPlanArticleSlot(importedLong.article!.articleId, 1, 'Dosya', importedThreaded.file.fileId, threadedStory.storyId)],
    }),
  });
  assert.equal(bindRes.status, 200, await bindRes.clone().text());
  const v2Plan = (await bindRes.json() as { plan: { planId: string; version: number } }).plan;
  const { bodyStyleId, headingStyleId } = resolveBodyAndHeadingStyles(importedThreaded.idmlReport!);

  const composeRes = await postSignedCompose(baseUrl, v2Plan.planId, {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedThreaded.file.fileId,
    idmlSourceSha256: importedThreaded.file.sha256,
    planId: v2Plan.planId,
    planVersion: v2Plan.version,
    mode: 'single',
    producer: 'overflow-safe-v1',
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-threaded-single-0001',
    articles: [buildComposeArticlePayload({
      article: importedLong.article!,
      file: importedLong.file,
      targetStoryId: threadedStory.storyId,
      lossReportDigest: longLossDigest,
      bodyStyleId,
      headingStyleId,
    })],
  });
  assert.equal(composeRes.status, 201, await composeRes.clone().text());
  const result = await composeRes.json() as {
    idmlDownloadUrl: string;
    composition: { nativeLayoutVerified: boolean; qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string } };
    qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string };
  };
  assertStructuralQcPassed(result);

  const downloadRes = await apiFetch(`${baseUrl}${result.idmlDownloadUrl}`, { headers: { Origin: baseUrl } });
  assert.equal(downloadRes.status, 200);
  const derivativeReport = await inspectIdmlBuffer(Buffer.from(await downloadRes.arrayBuffer()), {
    fileId: 'file-deriv-threaded',
    fileName: 'derivative-threaded.idml',
  });
  const derivativeFrames = derivativeReport.textFrames.filter(
    (frame) => frame.parentStoryId === threadedStory.storyId && frame.isVisible && frame.spreadType === 'document-spread',
  );
  assertReciprocalFrameThread(derivativeFrames);
});

test('overflow-safe-idml-derived-v2 composes multi-article issue with collision-free IDs', async (t) => {
  const { repository, project, baseUrl } = await setupTestApp(t, 'folioweave-v2-multi-', 'V2 Multi', 'Taşma Dergisi');
  const importedThree = await repository.ingestBuffer(project.projectId, 'three-stories.idml', await buildSyntheticIdmlBuffer('three-active-stories'), false);
  const activeStories = importedThree.idmlReport!.stories.filter((s) => s.isActive && s.editSafety === 'safe-editable');
  assert.ok(activeStories.length >= 2);

  const docxA = await buildLongTurkishDocx('Birinci Makale', 18);
  const docxB = await buildLongTurkishDocx('İkinci Makale', 18);
  const articleA = await repository.ingestBuffer(project.projectId, 'issue-a.docx', docxA, false);
  const articleB = await repository.ingestBuffer(project.projectId, 'issue-b.docx', docxB, false);
  const lossA = await computeArticleLossDigest(articleA.article!, articleA.file, docxA, 'issue-a.docx');
  const lossB = await computeArticleLossDigest(articleB.article!, articleB.file, docxB, 'issue-b.docx');

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const patchRes = await apiFetch(`${baseUrl}/api/issue-plans/${initialPlan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: initialPlan.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [
        buildPlanArticleSlot(articleA.article!.articleId, 1, 'Bölüm 1', importedThree.file.fileId, activeStories[0]!.storyId),
        buildPlanArticleSlot(articleB.article!.articleId, 2, 'Bölüm 2', importedThree.file.fileId, activeStories[1]!.storyId),
      ],
    }),
  });
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  const multiPlan = (await patchRes.json() as { plan: { planId: string; version: number } }).plan;
  const { bodyStyleId, headingStyleId } = resolveBodyAndHeadingStyles(importedThree.idmlReport!);

  const composeRes = await postSignedCompose(baseUrl, multiPlan.planId, {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedThree.file.fileId,
    idmlSourceSha256: importedThree.file.sha256,
    planId: multiPlan.planId,
    planVersion: multiPlan.version,
    mode: 'issue',
    producer: 'overflow-safe-v1',
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-multi-article-0001',
    articles: [
      buildComposeArticlePayload({ article: articleA.article!, file: articleA.file, targetStoryId: activeStories[0]!.storyId, lossReportDigest: lossA, bodyStyleId, headingStyleId }),
      buildComposeArticlePayload({ article: articleB.article!, file: articleB.file, targetStoryId: activeStories[1]!.storyId, lossReportDigest: lossB, bodyStyleId, headingStyleId }),
    ],
  });
  assert.equal(composeRes.status, 201, await composeRes.clone().text());
  const multiResult = await composeRes.json() as {
    idmlDownloadUrl: string;
    composition: { nativeLayoutVerified: boolean; qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string } };
    qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string };
  };
  assertStructuralQcPassed(multiResult);

  const multiDownload = await apiFetch(`${baseUrl}${multiResult.idmlDownloadUrl}`, { headers: { Origin: baseUrl } });
  assert.equal(multiDownload.status, 200);
  const multiReport = await inspectIdmlBuffer(Buffer.from(await multiDownload.arrayBuffer()), {
    fileId: 'file-deriv-multi',
    fileName: 'multi-article-derivative.idml',
  });
  assertUniqueIdmlIds(multiReport);
});

test('overflow-safe-idml-derived-v2 refuses DOCX tables and endnotes with explicit server codes', async (t) => {
  const { repository, project, baseUrl } = await setupTestApp(t, 'folioweave-v2-refuse-', 'Refusal Tests', 'Red Dergisi');
  const { baseIdmlBuffer } = await buildTurkishMultiPageSyntheticPair();
  const importedLayout = await repository.ingestBuffer(project.projectId, 'base.idml', baseIdmlBuffer, false);
  const story = importedLayout.idmlReport!.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const bodyStyle = importedLayout.idmlReport!.styles.find((s) => s.kind === 'paragraph')!;

  const tableDocx = await buildSyntheticDocxBuffer('complex-article');
  const endnoteDocx = await buildDocxWithEndnote();
  const importedTable = await repository.ingestBuffer(project.projectId, 'table-article.docx', tableDocx, false);
  const importedEndnote = await repository.ingestBuffer(project.projectId, 'endnote-article.docx', endnoteDocx, false);
  const tableLoss = await computeArticleLossDigest(importedTable.article!, importedTable.file, tableDocx, 'table-article.docx');
  const endnoteLoss = await computeArticleLossDigest(importedEndnote.article!, importedEndnote.file, endnoteDocx, 'endnote-article.docx');

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const patchRes = await apiFetch(`${baseUrl}/api/issue-plans/${initialPlan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: initialPlan.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [
        buildPlanArticleSlot(importedTable.article!.articleId, 1, 'Tablo', importedLayout.file.fileId, story.storyId),
        buildPlanArticleSlot(importedEndnote.article!.articleId, 2, 'Sonnot', importedLayout.file.fileId, story.storyId),
      ],
    }),
  });
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  const plan = (await patchRes.json() as { plan: { planId: string; version: number } }).plan;

  const baseUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedLayout.file.fileId,
    idmlSourceSha256: importedLayout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
  };
  const tableRes = await postSignedCompose(baseUrl, plan.planId, {
    ...baseUnsigned,
    idempotencyKey: 'v2-refuse-table-0001',
    articles: [buildComposeArticlePayload({ article: importedTable.article!, file: importedTable.file, targetStoryId: story.storyId, lossReportDigest: tableLoss, bodyStyleId: bodyStyle.styleId })],
  });
  assert.equal(tableRes.status, 422);
  assert.match(await tableRes.text(), /OVERFLOW_UNSUPPORTED_DOCX_CONTENT|OVERFLOW_TABLE_REFUSED|table/i);

  const endnoteRes = await postSignedCompose(baseUrl, plan.planId, {
    ...baseUnsigned,
    idempotencyKey: 'v2-refuse-endnote-0001',
    articles: [buildComposeArticlePayload({ article: importedEndnote.article!, file: importedEndnote.file, targetStoryId: story.storyId, lossReportDigest: endnoteLoss, bodyStyleId: bodyStyle.styleId })],
  });
  assert.equal(endnoteRes.status, 422);
  assert.match(await endnoteRes.text(), /OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote|COMPOSITION_CAPABILITY_DISABLED:notes/);
});

test('composerModel includes producer/profileRef in canonical signed digest and evaluates overflow preflight diagnostics', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composer-model-'));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repository);
    await rm(root, { recursive: true, force: true });
  });
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Composer Model Test', publicationTitle: 'Model Dergisi' });
  const imported = await repository.ingestBuffer(project.projectId, 'plain.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  const article = imported.article!;

  const roleStyles = Object.fromEntries(
    article.segments.map((seg) => [seg.role, { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null }]),
  );
  const articleMappings: ComposerArticleMappings = {
    [article.articleId]: { targetStoryId: 'u100', seededFromPlan: true, roleStyles },
  };
  const readiness = evaluateArticleReadiness({
    selectedArticles: [article],
    sortedBlocksByArticleId: new Map([[article.articleId, article.segments]]),
    roleSummariesByArticleId: new Map([[article.articleId, summarizeArticleRoles(article.segments)]]),
    articleMappings,
    activeEditableStoryIds: new Set(['u100']),
  });

  const baseInput = {
    projectId: project.projectId,
    sourceIdml: { fileId: 'idml-1', sha256: 'a'.repeat(64) },
    plan: { planId: 'plan-1', version: 1 },
    mode: 'single' as const,
    articleReadiness: readiness,
    articleMappings,
    idempotencyKey: 'model-test-0001',
  };
  const defaultProposal = buildIssueCompositionProposal(baseInput);
  assert.equal(defaultProposal.producer, undefined);
  assert.equal(defaultProposal.profileRef, undefined);

  const v2Signed = await createSignedIssueCompositionRequest({ ...baseInput, producer: 'overflow-safe-v1', profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF });
  const v1Signed = await createSignedIssueCompositionRequest({ ...baseInput, producer: 'overflow-safe-v1', profileRef: OVERFLOW_SAFE_V1_PROFILE_REF });
  assert.equal(v2Signed.request.producer, 'overflow-safe-v1');
  assert.deepEqual(v2Signed.request.profileRef, OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF);
  assert.notEqual(v2Signed.digest, v1Signed.digest);

  const v2Profile = listCompositionProfiles().find((item) => item.profileRef.profileId === 'overflow-safe-idml-derived-v2')!;
  const preflight = evaluateOverflowPreflight({
    producer: 'overflow-safe-v1',
    selectedProfile: v2Profile,
    plan: { compositionProfileRef: undefined },
    mode: 'single',
    articleReadiness: readiness.map((item) => ({ ...item, lossReportSummary: { tableCount: 1, endnoteCount: 1, unsupportedBlocks: 2 } })),
    articleMappings,
    styles: [{ styleId: 'ParagraphStyle/Body', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: 'Georgia', pointSize: 11, leading: '15' }],
    textFrames: [{
      frameId: 'tf-1', parentStoryId: 'u100', parentStoryResolved: true, previousFrameId: null, nextFrameId: null,
      nestingDepth: 0, resolutionConfidence: 'exact', spreadId: 'sp-1', spreadType: 'document-spread',
      pageId: 'pg-1', isVisible: true, columnCount: 2, columnGutterPt: 14, bounds: { top: 0, left: 0, bottom: 500, right: 350 },
    }],
  });
  assert.equal(preflight.eligible, false);
  assert.equal(preflight.planProfileMatches, false);
  assert.ok(preflight.issues.some((issue) => issue.code === 'PLAN_PROFILE_UNBOUND'));
  assert.ok(preflight.issues.some((issue) => issue.code === 'UNSUPPORTED_DOCX_TABLE'));
  assert.ok(preflight.issues.some((issue) => issue.code === 'UNSUPPORTED_DOCX_ENDNOTE'));
  assert.equal(preflight.typographyPreviews[0]?.fontSizePt, 11);
  assert.equal(preflight.typographyPreviews[0]?.leadingPt, 15);
  assert.equal(preflight.typographyPreviews[0]?.columnGutterPt, 14);
});
