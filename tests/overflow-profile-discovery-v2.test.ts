import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

async function patchIdmlStylesAndGutter(
  idmlBuffer: Buffer,
  options: { pointSize?: number; leading?: string | number; gutterPt?: number; columnCount?: number },
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(idmlBuffer);
  const stylesEntry = zip.file('Resources/Styles.xml');
  if (stylesEntry && (options.pointSize !== undefined || options.leading !== undefined)) {
    let stylesXml = await stylesEntry.async('string');
    if (options.pointSize !== undefined) {
      stylesXml = stylesXml.replace(/PointSize="[^"]*"/g, `PointSize="${options.pointSize}"`);
    }
    if (options.leading !== undefined) {
      if (stylesXml.includes('<Leading')) {
        stylesXml = stylesXml.replace(/<Leading[^>]*>[^<]*<\/Leading>/g, `<Leading type="unit">${options.leading}</Leading>`);
      } else {
        stylesXml = stylesXml.replace(
          /(<ParagraphStyle\b[^>]*Name="Body"[^>]*>)/,
          `$1<Properties><Leading type="unit">${options.leading}</Leading></Properties>`,
        );
      }
    }
    zip.file('Resources/Styles.xml', stylesXml);
  }
  if (options.gutterPt !== undefined || options.columnCount !== undefined) {
    for (const entryName of Object.keys(zip.files)) {
      if (!entryName.startsWith('Spreads/') || !entryName.endsWith('.xml')) continue;
      let spreadXml = await zip.file(entryName)!.async('string');
      if (spreadXml.includes('<TextFramePreference')) {
        if (options.columnCount !== undefined) {
          spreadXml = spreadXml.replace(/TextColumnCount="[^"]*"/g, `TextColumnCount="${options.columnCount}"`);
        }
        if (options.gutterPt !== undefined) {
          if (spreadXml.includes('TextColumnGutter="')) {
            spreadXml = spreadXml.replace(/TextColumnGutter="[^"]*"/g, `TextColumnGutter="${options.gutterPt}"`);
          } else {
            spreadXml = spreadXml.replace(/<TextFramePreference\b/g, `<TextFramePreference TextColumnGutter="${options.gutterPt}"`);
          }
        }
      } else if (spreadXml.includes('<TextFrame ')) {
        const attrs = [
          options.columnCount !== undefined ? `TextColumnCount="${options.columnCount}"` : 'TextColumnCount="2"',
          options.gutterPt !== undefined ? `TextColumnGutter="${options.gutterPt}"` : '',
        ].filter(Boolean).join(' ');
        spreadXml = spreadXml.replace(/(<TextFrame\b[^>]*>)/g, `$1<TextFramePreference ${attrs} />`);
      }
      zip.file(entryName, spreadXml);
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildLongTurkishDocx(label: string, paragraphCount = 24): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('plain-article');
  const zip = await JSZip.loadAsync(base);
  const bodyParagraphs = Array.from({ length: paragraphCount }, (_, index) =>
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${label} — Paragraf ${index + 1}: İstanbul kıyısında yeni eşikler, çağdaş dergi tipografisi, şölen ve ışıkla işlenen sütun akışı için uzun deneme metni.</w:t></w:r></w:p>`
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

test('GET /api/composition-profiles returns canonical v1 and v2 profiles accepted by issue plan endpoints', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-profile-discovery-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Profile Discovery', publicationTitle: 'Profil Dergisi' });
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

  const profilesResponse = await apiFetch(`${baseUrl}/api/composition-profiles`);
  assert.equal(profilesResponse.status, 200);
  assert.equal(profilesResponse.headers.get('cache-control'), 'no-store');
  const payload = await profilesResponse.json() as { profiles: unknown[] };
  assert.equal(payload.profiles.length, 2);
  const parsed = payload.profiles.map((item) => CompositionProfileCatalogItemSchema.parse(item));
  const v1 = parsed.find((item) => item.profileRef.profileId === 'overflow-safe-v1');
  const v2 = parsed.find((item) => item.profileRef.profileId === 'overflow-safe-idml-derived-v2');
  assert.ok(v1);
  assert.ok(v2);
  assert.deepEqual(v1.profileRef, OVERFLOW_SAFE_V1_PROFILE_REF);
  assert.deepEqual(v2.profileRef, OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF);
  assert.equal(v1.supportsMultiArticleIssue, false);
  assert.equal(v1.supportsMultiFrameSource, false);
  assert.equal(v2.supportsMultiArticleIssue, true);
  assert.equal(v2.supportsMultiFrameSource, true);
  assert.equal(v2.typographySource, 'idml-derived');

  // Bind v2 profileRef to an existing issue plan via PATCH
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const plan = snapshot.issuePlans[0]!;
  const patchOk = await apiFetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: plan.version,
      compositionProfileRef: v2.profileRef,
    }),
  });
  assert.equal(patchOk.status, 200, await patchOk.clone().text());
  const patched = await patchOk.json() as { plan: { compositionProfileRef?: unknown; version: number } };
  assert.deepEqual(patched.plan.compositionProfileRef, v2.profileRef);

  // Reject tampered hash with 422
  const patchBad = await apiFetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: patched.plan.version,
      compositionProfileRef: {
        ...v2.profileRef,
        profileContentSha256: '0'.repeat(64),
      },
    }),
  });
  assert.equal(patchBad.status, 422);

  // Also accepted by POST /api/issue-plans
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
  const styledIdml = await patchIdmlStylesAndGutter(baseIdml, {
    pointSize: 11.5,
    leading: 15.5,
    columnCount: 2,
    gutterPt: 16,
  });
  const styledReport = await inspectIdmlBuffer(styledIdml, { fileId: 'file-styled', fileName: 'styled-threaded.idml' });
  const activeFrames = styledReport.textFrames.filter(
    (frame) => frame.isVisible && frame.spreadType === 'document-spread',
  );
  assert.ok(activeFrames.length >= 2);
  assert.equal(activeFrames[0]!.columnGutterPt, 16);
  assert.equal(activeFrames[0]!.columnCount, 2);

  const bodyStyle = styledReport.styles.find((style) => style.kind === 'paragraph' && style.name === 'Body')
    ?? styledReport.styles.find((style) => style.kind === 'paragraph');
  assert.ok(bodyStyle);
  assert.equal(bodyStyle.pointSize, 11.5);
  assert.equal(bodyStyle.leading, '15.5');

  const templatePageBounds = styledReport.spreads[0]!.pages[0]!.rawBounds!;
  const templateFrameBounds = activeFrames[0]!.bounds!;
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
    templatePageBounds,
    templateFrameBounds,
  });
  assert.equal(derived.typography.fontSizePt, 11.5);
  assert.equal(derived.typography.leadingPt, 15.5);
  assert.equal(derived.frameColumnGuttersPt[0], 16);
  assert.equal(derived.warnings.length, 0);

  // Fallback case: style with Auto leading and missing gutter on multi-column frame
  const fallbackIdml = await patchIdmlStylesAndGutter(baseIdml, {
    leading: 'Auto',
    columnCount: 2,
  });
  const fallbackReport = await inspectIdmlBuffer(fallbackIdml, { fileId: 'file-fallback', fileName: 'fallback-threaded.idml' });
  const fallbackFrames = fallbackReport.textFrames.filter(
    (frame) => frame.isVisible && frame.spreadType === 'document-spread',
  );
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

test('overflow-safe-idml-derived-v2 composes pre-threaded multi-frame story and multi-article issue with collision-free IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-v2-compose-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'V2 Overflow Composer', publicationTitle: 'Taşma Dergisi' });

  // 1) Multi-frame pre-threaded story test (threaded-story has 2 linked active frames)
  const threadedIdml = await patchIdmlStylesAndGutter(await buildSyntheticIdmlBuffer('threaded-story'), {
    pointSize: 10.5,
    leading: 14,
    columnCount: 2,
    gutterPt: 14,
  });
  const importedThreaded = await repository.ingestBuffer(project.projectId, 'threaded.idml', threadedIdml, false);
  assert.ok(importedThreaded.idmlReport);
  const threadedStory = importedThreaded.idmlReport.stories.find((story) => story.isActive && story.editSafety === 'safe-editable');
  assert.ok(threadedStory);
  const activeThreadedFrames = importedThreaded.idmlReport.textFrames.filter(
    (frame) => frame.parentStoryId === threadedStory.storyId && frame.isVisible && frame.spreadType === 'document-spread',
  );
  assert.ok(activeThreadedFrames.length >= 2, 'Expected pre-threaded story with 2+ active frames');

  const longDocx = await buildLongTurkishDocx('Çok Çerçeveli Makale', 28);
  const importedLong = await repository.ingestBuffer(project.projectId, 'long-article.docx', longDocx, false);
  assert.ok(importedLong.article);
  const longCompiled = await compileDocxFidelity(longDocx, {
    articleId: importedLong.article.articleId,
    sourceFileId: importedLong.file.fileId,
    fileName: 'long-article.docx',
  });
  const longLossDigest = computeDocxLossReportDigest(longCompiled.lossReport);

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

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const bindV2Plan = await apiFetch(`${baseUrl}/api/issue-plans/${initialPlan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: initialPlan.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [{
        articleId: importedLong.article.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
        targetIssueFileId: importedThreaded.file.fileId,
        targetStoryId: threadedStory.storyId,
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      }],
    }),
  });
  assert.equal(bindV2Plan.status, 200, await bindV2Plan.clone().text());
  const v2Plan = (await bindV2Plan.json() as { plan: { planId: string; version: number } }).plan;

  const paragraphStyles = importedThreaded.idmlReport.styles.filter((s) => s.kind === 'paragraph');
  const bodyStyleId = paragraphStyles.find((s) => /body|govde/i.test(s.name))?.styleId ?? paragraphStyles[0]!.styleId;
  const headingStyleId = paragraphStyles.find((s) => /head|baslik/i.test(s.name))?.styleId ?? bodyStyleId;

  const threadedUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedThreaded.file.fileId,
    idmlSourceSha256: importedThreaded.file.sha256,
    planId: v2Plan.planId,
    planVersion: v2Plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-threaded-single-0001',
    articles: [{
      articleId: importedLong.article.articleId,
      docxFileId: importedLong.file.fileId,
      docxSha256: importedLong.file.sha256,
      targetStoryId: threadedStory.storyId,
      lossReportDigest: longLossDigest,
      roleStyleMappings: [...new Set(importedLong.article.segments.map((s) => s.role))].map((role) => ({
        role,
        paragraphStyleId: role === 'headline' ? headingStyleId : bodyStyleId,
      })),
      blocks: importedLong.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
  };
  const threadedRequest = {
    ...threadedUnsigned,
    proposalDigest: await digestIssueCompositionProposal(threadedUnsigned),
  };
  const threadedComposeRes = await apiFetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(v2Plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify(threadedRequest),
  });
  assert.equal(threadedComposeRes.status, 201, await threadedComposeRes.clone().text());
  const threadedResult = await threadedComposeRes.json() as {
    idmlDownloadUrl: string;
    composition: {
      compositionId: string;
      status: string;
      nativeLayoutVerified: boolean;
      overset: string;
      qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string; warnings: string[] };
    };
    qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string; warnings: string[] };
  };
  const threadedQc = threadedResult.qcReport ?? threadedResult.composition.qcReport;
  if (threadedQc) {
    assert.equal(threadedQc.status, 'passed');
    assert.equal(threadedQc.nativeLayoutVerified, false);
    assert.equal(threadedQc.overset, 'not-measured');
  } else {
    assert.equal(threadedResult.composition.nativeLayoutVerified, false);
  }

  // Re-inspect derivative IDML to verify reciprocal thread links
  const downloadRes = await apiFetch(`${baseUrl}${threadedResult.idmlDownloadUrl}`);
  assert.equal(downloadRes.status, 200);
  const derivativeBuffer = Buffer.from(await downloadRes.arrayBuffer());
  const derivativeReport = await inspectIdmlBuffer(derivativeBuffer, { fileId: 'file-deriv-threaded', fileName: 'derivative-threaded.idml' });
  const derivativeFrames = derivativeReport.textFrames.filter(
    (frame) => frame.parentStoryId === threadedStory.storyId && frame.isVisible && frame.spreadType === 'document-spread',
  );
  assert.ok(derivativeFrames.length >= 2);
  for (let i = 0; i < derivativeFrames.length; i++) {
    const frame = derivativeFrames[i]!;
    if (i > 0) {
      assert.equal(frame.previousFrameId, derivativeFrames[i - 1]!.frameId);
    }
    if (i < derivativeFrames.length - 1) {
      assert.equal(frame.nextFrameId, derivativeFrames[i + 1]!.frameId);
    }
  }

  // 2) Multi-article issue composition (2 articles in deterministic plan order)
  const threeStoryIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const importedThree = await repository.ingestBuffer(project.projectId, 'three-stories.idml', threeStoryIdml, false);
  assert.ok(importedThree.idmlReport);
  const activeStories = importedThree.idmlReport.stories.filter((s) => s.isActive && s.editSafety === 'safe-editable');
  assert.ok(activeStories.length >= 2);

  const docxA = await buildLongTurkishDocx('Birinci Makale', 18);
  const docxB = await buildLongTurkishDocx('İkinci Makale', 18);
  const articleA = await repository.ingestBuffer(project.projectId, 'issue-a.docx', docxA, false);
  const articleB = await repository.ingestBuffer(project.projectId, 'issue-b.docx', docxB, false);
  assert.ok(articleA.article && articleB.article);
  const lossA = computeDocxLossReportDigest((await compileDocxFidelity(docxA, {
    articleId: articleA.article.articleId,
    sourceFileId: articleA.file.fileId,
    fileName: 'issue-a.docx',
  })).lossReport);
  const lossB = computeDocxLossReportDigest((await compileDocxFidelity(docxB, {
    articleId: articleB.article.articleId,
    sourceFileId: articleB.file.fileId,
    fileName: 'issue-b.docx',
  })).lossReport);

  const createIssuePlanRes = await apiFetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      projectId: project.projectId,
      issueTitle: 'Çok Makaleli Sayı',
      issueNumber: '3',
      targetPageBudget: 24,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    }),
  });
  assert.equal(createIssuePlanRes.status, 201, await createIssuePlanRes.clone().text());
  const multiPlanInit = (await createIssuePlanRes.json() as { plan: { planId: string; version: number } }).plan;

  const patchMultiPlanRes = await apiFetch(`${baseUrl}/api/issue-plans/${multiPlanInit.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: multiPlanInit.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [
        {
          articleId: articleA.article.articleId,
          position: 1,
          sectionLabel: 'Bölüm 1',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
          targetIssueFileId: importedThree.file.fileId,
          targetStoryId: activeStories[0]!.storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
        {
          articleId: articleB.article.articleId,
          position: 2,
          sectionLabel: 'Bölüm 2',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
          targetIssueFileId: importedThree.file.fileId,
          targetStoryId: activeStories[1]!.storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
      ],
    }),
  });
  assert.equal(patchMultiPlanRes.status, 200, await patchMultiPlanRes.clone().text());
  const multiPlan = (await patchMultiPlanRes.json() as { plan: { planId: string; version: number } }).plan;

  const threeStyles = importedThree.idmlReport.styles.filter((s) => s.kind === 'paragraph');
  const threeBody = threeStyles.find((s) => /body|govde/i.test(s.name))?.styleId ?? threeStyles[0]!.styleId;
  const threeHeading = threeStyles.find((s) => /head|baslik/i.test(s.name))?.styleId ?? threeBody;

  const multiUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedThree.file.fileId,
    idmlSourceSha256: importedThree.file.sha256,
    planId: multiPlan.planId,
    planVersion: multiPlan.version,
    mode: 'issue' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-multi-article-0001',
    articles: [
      {
        articleId: articleA.article.articleId,
        docxFileId: articleA.file.fileId,
        docxSha256: articleA.file.sha256,
        targetStoryId: activeStories[0]!.storyId,
        lossReportDigest: lossA,
        roleStyleMappings: [...new Set(articleA.article.segments.map((s) => s.role))].map((role) => ({
          role,
          paragraphStyleId: role === 'headline' ? threeHeading : threeBody,
        })),
        blocks: articleA.article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
      {
        articleId: articleB.article.articleId,
        docxFileId: articleB.file.fileId,
        docxSha256: articleB.file.sha256,
        targetStoryId: activeStories[1]!.storyId,
        lossReportDigest: lossB,
        roleStyleMappings: [...new Set(articleB.article.segments.map((s) => s.role))].map((role) => ({
          role,
          paragraphStyleId: role === 'headline' ? threeHeading : threeBody,
        })),
        blocks: articleB.article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
    ],
  };

  const multiComposeRes = await apiFetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(multiPlan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      ...multiUnsigned,
      proposalDigest: await digestIssueCompositionProposal(multiUnsigned),
    }),
  });
  assert.equal(multiComposeRes.status, 201, await multiComposeRes.clone().text());
  const multiResult = await multiComposeRes.json() as {
    idmlDownloadUrl: string;
    composition: {
      compositionId: string;
      nativeLayoutVerified: boolean;
      qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string };
    };
    qcReport?: { status: string; nativeLayoutVerified: boolean; overset: string };
  };
  const multiQc = multiResult.qcReport ?? multiResult.composition.qcReport;
  if (multiQc) {
    assert.equal(multiQc.status, 'passed');
    assert.equal(multiQc.nativeLayoutVerified, false);
    assert.equal(multiQc.overset, 'not-measured');
  } else {
    assert.equal(multiResult.composition.nativeLayoutVerified, false);
  }

  // Verify unique spread, page, and frame IDs in derivative IDML
  const multiDownload = await apiFetch(`${baseUrl}${multiResult.idmlDownloadUrl}`);
  assert.equal(multiDownload.status, 200);
  const multiReport = await inspectIdmlBuffer(Buffer.from(await multiDownload.arrayBuffer()), { fileId: 'file-deriv-multi', fileName: 'multi-article-derivative.idml' });
  const spreadIds = multiReport.spreads.map((s) => s.spreadId);
  assert.equal(new Set(spreadIds).size, spreadIds.length, 'Spread IDs must be unique');
  const pageIds = multiReport.spreads.flatMap((s) => s.pages.map((p) => p.pageId));
  assert.equal(new Set(pageIds).size, pageIds.length, 'Page IDs must be unique');
  const frameIds = multiReport.textFrames.map((f) => f.frameId);
  assert.equal(new Set(frameIds).size, frameIds.length, 'TextFrame IDs must be unique');
});

test('overflow-safe-idml-derived-v2 refuses DOCX tables and endnotes with explicit server codes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-v2-refuse-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Refusal Tests', publicationTitle: 'Red Dergisi' });
  const { baseIdmlBuffer } = await buildTurkishMultiPageSyntheticPair();
  const importedLayout = await repository.ingestBuffer(project.projectId, 'base.idml', baseIdmlBuffer, false);
  assert.ok(importedLayout.idmlReport);
  const story = importedLayout.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const bodyStyle = importedLayout.idmlReport.styles.find((s) => s.kind === 'paragraph')!;

  const tableDocx = await buildSyntheticDocxBuffer('complex-article');
  const endnoteDocx = await buildDocxWithEndnote();
  const importedTable = await repository.ingestBuffer(project.projectId, 'table-article.docx', tableDocx, false);
  const importedEndnote = await repository.ingestBuffer(project.projectId, 'endnote-article.docx', endnoteDocx, false);
  assert.ok(importedTable.article && importedEndnote.article);
  const tableLoss = computeDocxLossReportDigest((await compileDocxFidelity(tableDocx, {
    articleId: importedTable.article.articleId,
    sourceFileId: importedTable.file.fileId,
    fileName: 'table-article.docx',
  })).lossReport);
  const endnoteLoss = computeDocxLossReportDigest((await compileDocxFidelity(endnoteDocx, {
    articleId: importedEndnote.article.articleId,
    sourceFileId: importedEndnote.file.fileId,
    fileName: 'endnote-article.docx',
  })).lossReport);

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

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const patchRes = await apiFetch(`${baseUrl}/api/issue-plans/${initialPlan.planId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      expectedVersion: initialPlan.version,
      compositionProfileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
      articles: [
        {
          articleId: importedTable.article.articleId,
          position: 1,
          sectionLabel: 'Tablo',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          targetIssueFileId: importedLayout.file.fileId,
          targetStoryId: story.storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
        {
          articleId: importedEndnote.article.articleId,
          position: 2,
          sectionLabel: 'Sonnot',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          targetIssueFileId: importedLayout.file.fileId,
          targetStoryId: story.storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
      ],
    }),
  });
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  const plan = (await patchRes.json() as { plan: { planId: string; version: number } }).plan;

  // 1) Table article refused
  const tableUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedLayout.file.fileId,
    idmlSourceSha256: importedLayout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-refuse-table-0001',
    articles: [{
      articleId: importedTable.article.articleId,
      docxFileId: importedTable.file.fileId,
      docxSha256: importedTable.file.sha256,
      targetStoryId: story.storyId,
      lossReportDigest: tableLoss,
      roleStyleMappings: [...new Set(importedTable.article.segments.map((s) => s.role))].map((role) => ({
        role,
        paragraphStyleId: bodyStyle.styleId,
      })),
      blocks: importedTable.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
  };
  const tableRes = await apiFetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      ...tableUnsigned,
      proposalDigest: await digestIssueCompositionProposal(tableUnsigned),
    }),
  });
  assert.equal(tableRes.status, 422);
  const tableErr = await tableRes.text();
  assert.match(tableErr, /OVERFLOW_UNSUPPORTED_DOCX_CONTENT|OVERFLOW_TABLE_REFUSED|table/i);

  // 2) Endnote article refused
  const endnoteUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedLayout.file.fileId,
    idmlSourceSha256: importedLayout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    idempotencyKey: 'v2-refuse-endnote-0001',
    articles: [{
      articleId: importedEndnote.article.articleId,
      docxFileId: importedEndnote.file.fileId,
      docxSha256: importedEndnote.file.sha256,
      targetStoryId: story.storyId,
      lossReportDigest: endnoteLoss,
      roleStyleMappings: [...new Set(importedEndnote.article.segments.map((s) => s.role))].map((role) => ({
        role,
        paragraphStyleId: bodyStyle.styleId,
      })),
      blocks: importedEndnote.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
  };
  const endnoteRes = await apiFetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      ...endnoteUnsigned,
      proposalDigest: await digestIssueCompositionProposal(endnoteUnsigned),
    }),
  });
  assert.equal(endnoteRes.status, 422);
  const endnoteErr = await endnoteRes.text();
  assert.match(endnoteErr, /OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote|COMPOSITION_CAPABILITY_DISABLED:notes/);
});

test('composerModel includes producer/profileRef in canonical signed digest and evaluates overflow preflight diagnostics', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('plain-article');
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composer-model-'));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  try {
    await repository.ensureInitialized();
    const project = repository.createProject({ name: 'Composer Model Test', publicationTitle: 'Model Dergisi' });
    const imported = await repository.ingestBuffer(project.projectId, 'plain.docx', docxBuffer, false);
    assert.ok(imported.article);
    const article = imported.article;
    const roleStyles: Record<string, { paragraphStyleId: string | null; characterStyleId: string | null }> = {};
    for (const seg of article.segments) {
      roleStyles[seg.role] = { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null };
    }
    const articleMappings: ComposerArticleMappings = {
      [article.articleId]: {
        targetStoryId: 'u100',
        seededFromPlan: true,
        roleStyles,
      },
    };
    const sortedBlocksByArticleId = new Map([[article.articleId, article.segments]]);
    const roleSummariesByArticleId = new Map([[article.articleId, summarizeArticleRoles(article.segments)]]);
    const readiness = evaluateArticleReadiness({
      selectedArticles: [article],
      sortedBlocksByArticleId,
      roleSummariesByArticleId,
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

    // Default existing-story-v1 omits producer & profileRef
    const defaultProposal = buildIssueCompositionProposal(baseInput);
    assert.equal(defaultProposal.producer, undefined);
    assert.equal(defaultProposal.profileRef, undefined);

    // Overflow v2 vs v1 produce distinct signed proposal digests
    const v2Signed = await createSignedIssueCompositionRequest({
      ...baseInput,
      producer: 'overflow-safe-v1',
      profileRef: OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF,
    });
    const v1Signed = await createSignedIssueCompositionRequest({
      ...baseInput,
      producer: 'overflow-safe-v1',
      profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    });
    assert.equal(v2Signed.request.producer, 'overflow-safe-v1');
    assert.deepEqual(v2Signed.request.profileRef, OVERFLOW_SAFE_IDML_DERIVED_V2_PROFILE_REF);
    assert.notEqual(v2Signed.digest, v1Signed.digest);

    // Preflight catches unbound profile, table, and endnote
    const catalog = listCompositionProfiles();
    const v2Profile = catalog.find((item) => item.profileRef.profileId === 'overflow-safe-idml-derived-v2')!;
    const preflight = evaluateOverflowPreflight({
      producer: 'overflow-safe-v1',
      selectedProfile: v2Profile,
      plan: { compositionProfileRef: undefined },
      mode: 'single',
      articleReadiness: readiness.map((item) => ({
        ...item,
        lossReportSummary: { tableCount: 1, endnoteCount: 1, unsupportedBlocks: 2 },
      })),
      articleMappings,
      styles: [{ styleId: 'ParagraphStyle/Body', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: 'Georgia', pointSize: 11, leading: '15' }],
      textFrames: [{
        frameId: 'tf-1',
        parentStoryId: 'u100',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        spreadId: 'sp-1',
        spreadType: 'document-spread',
        pageId: 'pg-1',
        isVisible: true,
        columnCount: 2,
        columnGutterPt: 14,
        bounds: { top: 0, left: 0, bottom: 500, right: 350 },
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
  } finally {
    await releaseLeasedTestProjectRepository(repository);
    await rm(root, { recursive: true, force: true });
  }
});
