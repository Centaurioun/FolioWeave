import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer, buildTurkishMultiPageSyntheticPair } from '../packages/fixtures/src/index.ts';
import {
  digestIssueCompositionProposal,
  IssueCompositionRecordV2Schema,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import { analyzeStoryFlows, solveOverflowLayout } from '../packages/story-flow/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  projectDocxLedgerParagraphs,
} from '../packages/docx-core/src/index.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import {
  CompositionRefusalError,
  OVERFLOW_SAFE_V1_PROFILE_CONTENT,
  OVERFLOW_SAFE_V1_PROFILE_REF,
  OVERFLOW_SAFE_V2_PROFILE_CONTENT,
  OVERFLOW_SAFE_V2_PROFILE_REF,
  composeOverflowSafe,
  composeOverflowSafeV2,
  resolveOverflowSafeProfile,
} from '../src/server/overflow-composition-profile.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ApprovalClaimJournal, sha256Utf8NfcJson } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { createAppServer } from '../server.ts';

const tokensByOrigin = new Map<string, string>();
const rawFetch = globalThis.fetch;
function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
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

async function uniqueDocx(index: number): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  let document = await zip.file('word/document.xml')!.async('string');
  document = document.replace('İstanbul kıyısında yeni eşikler', `İstanbul kıyısında yeni eşikler ${index}`)
    .replace('İkinci paragraf:', `İkinci paragraf ${index}:`);
  if (index === 2) document = document.replace('w:pStyle w:val="Normal"', 'w:pStyle w:val="Quote"');
  if (index === 3) document = document.replace('w:pStyle w:val="Normal"', 'w:pStyle w:val="Subtitle"');
  zip.file('word/document.xml', document);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const PAIRING_SECRET = 'synthetic-native-publish-pairing-secret';
const APPROVAL_KEY = 'synthetic-native-publish-hmac-key-32-bytes-minimum';

async function syntheticOverflowLayout(input: {
  report: Awaited<ReturnType<typeof inspectIdmlBuffer>>;
  storyId: string; sourceSha256: string; planVersion: number; docx: Buffer; articleId: string; sourceFileId: string;
}) {
  const { report, storyId, sourceSha256, planVersion } = input;
  const ledger = await buildDocxContentLedger(input.docx, {
    articleId: input.articleId, sourceFileId: input.sourceFileId, fileName: 'composition-source.docx',
  });
  const blocks = projectDocxLedgerParagraphs(ledger.blocks).flowBlocks;
  const activeFrames = report.textFrames.filter(frame => frame.parentStoryId === storyId && frame.isVisible && frame.spreadType === 'document-spread');
  if (activeFrames.length !== 1) throw new Error('Expected one synthetic source frame');
  const initialFrame = activeFrames[0]!;
  if (!initialFrame.bounds || !initialFrame.pageId || !initialFrame.spreadId) throw new Error('OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE');
  const spread = report.spreads.find((candidate) => candidate.spreadId === initialFrame.spreadId);
  const page = spread?.pages.find((candidate) => candidate.pageId === initialFrame.pageId);
  if (!page?.rawBounds) throw new Error('OVERFLOW_INITIAL_PAGE_GEOMETRY_UNAVAILABLE');
  const frameWidthPt = Number((initialFrame.bounds.right - initialFrame.bounds.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds.bottom - initialFrame.bounds.top).toFixed(4));
  const pageWidthPt = Number((page.rawBounds.right - page.rawBounds.left).toFixed(4));
  const pageHeightPt = Number((page.rawBounds.bottom - page.rawBounds.top).toFixed(4));
  const typography = { ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography, marginsPt: { ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.marginsPt }, insetPt: { ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.insetPt } };
  const layout = solveOverflowLayout({
    storyId: storyId, blocks,
    initialFrames: [{ frameId: initialFrame.frameId, pageIndex: 0, pageId: initialFrame.pageId, spreadId: initialFrame.spreadId,
      widthPt: frameWidthPt, heightPt: frameHeightPt, columnCount: initialFrame.columnCount ?? 1,
      columnGutterPt: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.columnGutterPt, topPt: initialFrame.bounds.top, leftPt: initialFrame.bounds.left,
      pageBoundsPt: page.rawBounds }],
    typography, existingTotalPageCount: report.counts.pages, pageBoundsPt: page.rawBounds,
    planRevision: planVersion, sourceDocumentSha256: sourceSha256,
    policy: { allowFrameExpansion: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.allowFrameExpansion, allowPageExpansion: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.allowPageExpansion,
      maxContinuationFrames: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.maxContinuationFrames, maxContinuationPages: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.maxContinuationPages,
      targetPageBudget: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.targetPageBudget,
      templatePageGeometry: { pageWidthPt, pageHeightPt, frameWidthPt, frameHeightPt,
        columnCount: initialFrame.columnCount ?? 1, columnGutterPt: OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry.columnGutterPt } },
  });
  return JSON.stringify(layout);
}

async function initializeAuthority(root: string) {
  const authorityRoot = path.join(await realpath(root), 'synthetic-execution-authority');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  return authorityRoot;
}

async function exerciseAuthority(baseUrl: string, cookie: string, scopeRequest: {
  compositionId: string; fileId: string; planId: string;
  expectedVersion: number; operation: unknown; overflowLayoutJson?: string;
}) {
  const headers = { Origin: baseUrl, Cookie: cookie, 'Content-Type': 'application/json' };
  const post = (route: string, body: unknown) => fetch(`${baseUrl}/api/operations/execution-authority/${route}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const legacyAdmission = await fetch(`${baseUrl}/api/operations/admit`, {
    method: 'POST', headers, body: JSON.stringify({ nativePublish: true }),
  });
  assert.equal(legacyAdmission.status, 409);
  assert.equal((await legacyAdmission.json() as { error: string }).error, 'EXECUTION_AUTHORITY_REQUIRED');
  const created = await post('create-run', { scopeRequest });
  assert.equal(created.status, 200, await created.clone().text());
  const run = await created.json() as { runId: string; scopeDigest: string };
  assert.match(run.scopeDigest, /^[a-f0-9]{64}$/);
  const createReplay = await post('create-run', { scopeRequest });
  assert.equal(createReplay.status, 200);
  assert.deepEqual(await createReplay.json(), run);
  const status = await post('status', { runId: run.runId });
  assert.equal(status.status, 200);
  const saved = await status.json() as { scope: { productionRunId: string; descriptor: typeof scopeRequest; approvalScope: Record<string, unknown> } };
  assert.match(saved.scope.productionRunId, /^r59-[a-f0-9]{64}$/);
  assert.deepEqual(saved.scope.descriptor, scopeRequest);
  const approved = await post('issue-approval', { runId: run.runId, expiresInSeconds: 600 });
  assert.equal(approved.status, 200, await approved.clone().text());
  const { approvalId } = await approved.json() as { approvalId: string };
  const admissionRequest = { runId: run.runId, approvalId, idempotencyKey: 'synthetic-admission-key' };
  const admitted = await post('admit', admissionRequest);
  assert.equal(admitted.status, 200, await admitted.clone().text());
  const admission = await admitted.json() as { admissionId: string; jobId: string };
  const replay = await post('admit', admissionRequest);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), admission);
  const forged = await post('create-run', { scopeRequest: { ...scopeRequest, sourceSha256: 'f'.repeat(64) } });
  assert.ok(forged.status >= 400, await forged.clone().text());
  return { post, run, saved, admission };
}

test('three-article Composer API writes one derivative, reopens after restart, and reuses idempotent artifacts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-three-article-composition-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const executionAuthorityRoot = await initializeAuthority(root);
  const dataRoot = path.join(root, 'runtime');
  const projectRoot = path.join(dataRoot, 'projects-v1');
  const artifactRoot = path.join(root, 'artifacts');
  const jobRoot = path.join(root, 'jobs');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic Composer', publicationTitle: 'Synthetic Review' });
  const sourceIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const importedLayout = await repository.ingestBuffer(project.projectId, 'layout.idml', sourceIdml, false);
  assert.ok(importedLayout.idmlReport);
  const stories = importedLayout.idmlReport.stories.filter((item) => item.isActive && item.editSafety === 'safe-editable');
  assert.equal(stories.length, 3);
  const paragraphStyles = new Map(importedLayout.idmlReport.styles.filter((item) => item.kind === 'paragraph').map((item) => [item.name, item.styleId]));
  assert.ok(paragraphStyles.size >= 4);

  const imported = [];
  const sourceDocxBytes: Buffer[] = [];
  for (let i = 0; i < 3; i++) {
    const bytes = await uniqueDocx(i + 1);
    sourceDocxBytes.push(bytes);
    const result = await repository.ingestBuffer(project.projectId, `article-${i + 1}.docx`, bytes, false);
    assert.ok(result.article);
    imported.push(result);
  }
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const initialPlan = snapshot.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: imported.map((item, i) => ({
      articleId: item.article!.articleId,
      position: i + 1,
      sectionLabel: `Sentetik ${i + 1}`,
      archetypeCandidates: ['synthetic-source-grounded'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: importedLayout.file.fileId,
      targetStoryId: stories[i]!.storyId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    })),
  };
  repository.saveIssuePlan(plan);

  const lossDigests = await Promise.all(imported.map(async (item, i) => {
    const compiled = await compileDocxFidelity(sourceDocxBytes[i]!, {
      articleId: item.article!.articleId, sourceFileId: item.file.fileId, fileName: 'composition-source.docx',
    });
    return computeDocxLossReportDigest(compiled.lossReport);
  }));
  const articles = imported.map((item, i) => ({
    articleId: item.article!.articleId,
    docxFileId: item.file.fileId,
    docxSha256: item.file.sha256,
    targetStoryId: stories[i]!.storyId,
    lossReportDigest: lossDigests[i]!,
    roleStyleMappings: [...new Set(item.article!.segments.map((segment) => segment.role))].map((role) => ({
      role,
      paragraphStyleId: paragraphStyles.get(({ headline: 'Baslik_Ana', subtitle: 'Spot_Giris', pullQuote: 'Soru_Etiketi' } as Record<string, string>)[role] ?? 'Govde_Metin')!,
    })),
    blocks: item.article!.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex,
      role: segment.role,
      preservationStatus: segment.preservationStatus,
    })),
  }));
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedLayout.file.fileId,
    idmlSourceSha256: importedLayout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'issue' as const,
    articles,
    idempotencyKey: 'three-article-api-0001',
  };
  const request = { ...unsignedRequest, proposalDigest: await digestIssueCompositionProposal(unsignedRequest) };

  async function start(repo: ProjectRepository) {
    const jobStore = new NativeJobStore(jobRoot);
    const approvalStore = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
    const claimJournal = new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
      approvalStorePath: approvalStore.getStoragePath(),
    });
    const app = await createAppServer({
      projectRepository: repo,
      artifactStore: new LocalArtifactStore(artifactRoot),
      jobStore,
      approvalStore,
      claimJournal,
      dataRoot, executionAuthorityRoot,
      pairingSecret: PAIRING_SECRET,
      approvalHmacKey: APPROVAL_KEY,
    });
    const target = await listen(app);
    t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));
    return { ...target, jobStore, approvalStore, claimJournal };
  }

  const target = await start(repository);
  const endpoint = `${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`;
  const singleUnsigned = { ...unsignedRequest, mode: 'single' as const, articles: [articles[0]!], idempotencyKey: 'single-article-api-0001' };
  const singleRequest = { ...singleUnsigned, proposalDigest: await digestIssueCompositionProposal(singleUnsigned) };
  const singleResponse = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(singleRequest),
  });
  assert.equal(singleResponse.status, 201, await singleResponse.clone().text());
  const singleBody = await singleResponse.json() as { composition: { compositionId: string; derivativeSha256: string }; idmlDownloadUrl: string };
  assert.match(singleBody.composition.derivativeSha256, /^[a-f0-9]{64}$/);
  const singleDerivative = Buffer.from(await (await fetch(`${target.baseUrl}${singleBody.idmlDownloadUrl}`)).arrayBuffer());
  const singleZip = await JSZip.loadAsync(singleDerivative);
  const singleStory = await singleZip.file(stories[0]!.filePath)!.async('string');
  assert.ok(singleStory.includes(imported[0]!.article!.segments[0]!.text));

  const compose = () => fetch(endpoint, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  const response = await compose();
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as {
    composition: { compositionId: string; jobId: string; derivativeArtifactId: string; qcArtifactId: string; derivativeSha256: string; nativeLayoutVerified: false; articles: Array<{ targetStoryId: string }> };
    idmlDownloadUrl: string;
    qcDownloadUrl: string;
    job: { state: string; mode: string };
  };
  assert.equal(body.composition.nativeLayoutVerified, false);
  assert.equal(body.job.state, 'succeeded');
  assert.equal(body.job.mode, 'compose-idml');
  assert.deepEqual(body.composition.articles.map((item) => item.targetStoryId), stories.map((item) => item.storyId));

  const downloaded = await fetch(`${target.baseUrl}${body.idmlDownloadUrl}`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-type') ?? '', /application\/vnd\.adobe\.indesign-idml-package/);
  assert.match(downloaded.headers.get('content-disposition') ?? '', /\.idml/);
  const derivative = Buffer.from(await downloaded.arrayBuffer());
  assert.notDeepEqual(derivative, sourceIdml);
  assert.equal(importedLayout.file.sha256, repository.getFile(importedLayout.file.fileId)?.sha256);
  assert.deepEqual(repository.getFileBuffer(importedLayout.file.fileId), sourceIdml);
  for (let i = 0; i < 3; i++) assert.deepEqual(repository.getFileBuffer(imported[i]!.file.fileId), sourceDocxBytes[i]);

  const outputZip = await JSZip.loadAsync(derivative);
  for (let i = 0; i < 3; i++) {
    const story = stories[i]!;
    const xml = await outputZip.file(story.filePath)!.async('string');
    for (const segment of imported[i]!.article!.segments) assert.ok(xml.includes(segment.text));
  }
  const sourceZip = await JSZip.loadAsync(sourceIdml);
  const sourceOutputOrphan = await outputZip.file('Stories/Story_batch_orphan.xml')!.async('nodebuffer');
  const sourceOrphan = await sourceZip.file('Stories/Story_batch_orphan.xml')!.async('nodebuffer');
  assert.deepEqual(sourceOutputOrphan, sourceOrphan);

  const qcResponse = await fetch(`${target.baseUrl}${body.qcDownloadUrl}`);
  assert.equal(qcResponse.status, 200);
  const qcJson = await qcResponse.json() as { classification: string; articles: Array<{ targetStoryId: string }>; nativeCompatibility: string; structuralValidationReport: { status: string; outputSha256: string; verifiedStories: string[]; sourceBytesPreserved: boolean } };
  assert.equal(qcJson.classification, 'structurally-composed');
  assert.equal(qcJson.articles.length, 3);
  assert.equal(qcJson.nativeCompatibility, 'NOT TESTED');
  assert.equal(qcJson.structuralValidationReport.status, 'passed');
  assert.equal(qcJson.structuralValidationReport.outputSha256, body.composition.derivativeSha256);
  assert.deepEqual(qcJson.structuralValidationReport.verifiedStories, stories.map((item) => item.storyId));
  assert.equal(qcJson.structuralValidationReport.sourceBytesPreserved, true);

  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(dataRoot);
  await reopened.ensureInitialized();
  const saved = reopened.getIssueComposition(body.composition.compositionId);
  assert.ok(saved && 'lifecycleStatus' in saved && saved.lifecycleStatus === 'completed');
  const legacySaved = { ...saved } as Record<string, unknown>;
  delete legacySaved.producer;
  reopened.saveIssueComposition(legacySaved as Parameters<ProjectRepository['saveIssueComposition']>[0]);
  assert.equal((reopened.getIssueComposition(body.composition.compositionId) as { producer?: string } | undefined)?.producer, undefined);
  const reopenedServer = await start(reopened);
  const recordResponse = await fetch(`${reopenedServer.baseUrl}/api/compositions/${encodeURIComponent(body.composition.compositionId)}?projectId=${encodeURIComponent(project.projectId)}`);
  assert.equal(recordResponse.status, 200);
  const recordBody = await recordResponse.json() as { composition: { derivativeArtifactId: string }; job: { state: string } };
  assert.equal(recordBody.composition.derivativeArtifactId, body.composition.derivativeArtifactId);
  assert.equal(recordBody.job.state, 'succeeded');

  const repeatResponse = await fetch(`${reopenedServer.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
  });
  assert.equal(repeatResponse.status, 201, await repeatResponse.clone().text());
  const repeated = await repeatResponse.json() as typeof body;
  assert.equal(repeated.composition.jobId, body.composition.jobId);
  assert.equal(repeated.composition.derivativeArtifactId, body.composition.derivativeArtifactId);
  assert.equal(repeated.composition.qcArtifactId, body.composition.qcArtifactId);

  const pairing = await fetch(`${reopenedServer.baseUrl}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  });
  assert.equal(pairing.status, 200);
  const cookie = pairing.headers.get('set-cookie')!.split(';', 1)[0]!;
  const operation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'native-issuance-op-1',
    documentFingerprint: importedLayout.idmlReport!.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: stories[0]!.storyId, frameId: importedLayout.idmlReport!.textFrames.find((item) => item.parentStoryId === stories[0]!.storyId)!.frameId },
    sourceArticleId: imported[0]!.article!.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: importedLayout.file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };
  const legacy = await fetch(`${reopenedServer.baseUrl}/api/operations/approvals`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: importedLayout.file.fileId, operation, planId: plan.planId,
      expectedVersion: plan.version, nativePublish: true, compositionId: body.composition.compositionId }),
  });
  assert.equal(legacy.status, 409);
  assert.equal((await legacy.json() as { error: string }).error, 'EXECUTION_AUTHORITY_REQUIRED');
  const { saved: authoritySaved, post } = await exerciseAuthority(reopenedServer.baseUrl, cookie, {
    compositionId: body.composition.compositionId,
    fileId: importedLayout.file.fileId, planId: plan.planId, expectedVersion: plan.version, operation,
  });
  assert.equal(authoritySaved.scope.approvalScope.nativeSourceDocxSha256, imported[0]!.file.sha256);
  assert.equal(authoritySaved.scope.approvalScope.nativeComposedIdmlSha256, body.composition.derivativeSha256);
  const wrongComposition = await post('create-run', { scopeRequest: {
    compositionId: singleBody.composition.compositionId,
    fileId: importedLayout.file.fileId, planId: plan.planId, expectedVersion: plan.version,
    operation: { ...operation, operationId: 'native-issuance-forged-operation', sourceArticleId: 'missing-article' },
  } });
  assert.ok(wrongComposition.status >= 400);

});

test('Ruling 24 overflow-safe composition runs through the application route with frozen provenance', async (t) => {
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  assert.equal(pair.docxSha256, '0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7');
  assert.equal(pair.baseIdmlSha256, '23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351');

  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-r24-overflow-route-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic R24', publicationTitle: 'Synthetic R24' });
  const layout = await repository.ingestBuffer(project.projectId, 'r24-base.idml', pair.baseIdmlBuffer, false);
  const docx = await repository.ingestBuffer(project.projectId, 'r24-article.docx', pair.docxBuffer, false);
  assert.ok(layout.idmlReport && docx.article);
  assert.equal(layout.file.sha256, pair.baseIdmlSha256);
  const paragraphStyles = new Set(layout.idmlReport.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const basePlan = snapshot.issuePlans[0]!;
  const plan = {
    ...basePlan,
    version: basePlan.version + 1,
    updatedAt: new Date().toISOString(),
    compositionProfileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [{
      articleId: docx.article.articleId,
      position: 1,
      sectionLabel: 'Synthetic R24',
      archetypeCandidates: ['synthetic-source-grounded'],
      estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: layout.file.fileId,
      targetStoryId: pair.targetStoryId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);
  const styleForRole = (role: string) => role === 'headline' || role === 'heading'
    ? 'ParagraphStyle/Baslik_Ana'
    : ['subtitle', 'byline', 'lead', 'pullQuote'].includes(role)
      ? 'ParagraphStyle/Spot_Giris'
      : 'ParagraphStyle/Govde_Metin';
  const roles = [...new Set(docx.article.segments.map((segment) => segment.role))];
  const roleStyleMappings = roles.map((role) => ({ role, paragraphStyleId: styleForRole(role) }));
  for (const mapping of roleStyleMappings) assert.ok(paragraphStyles.has(mapping.paragraphStyleId), `style ${mapping.paragraphStyleId} must resolve`);
  const compiledOverflow = await compileDocxFidelity(pair.docxBuffer, {
    articleId: docx.article.articleId, sourceFileId: docx.file.fileId, fileName: 'composition-source.docx',
  });
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: layout.file.fileId,
    idmlSourceSha256: layout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: pair.targetStoryId,
      lossReportDigest: computeDocxLossReportDigest(compiledOverflow.lossReport),
      roleStyleMappings,
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'r24-overflow-route-001',
  };
  const request = { ...unsigned, proposalDigest: await digestIssueCompositionProposal(unsigned) };
  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  const approvals = new LocalApprovalStore(path.join(root, 'runtime', 'approval-records.json'));
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'runtime', 'approval-claims'), { approvalStorePath: approvals.getStoragePath() });
  const failNextFailedTransition = new Map<string, 'before' | 'after' | 'reconcile'>();
  const transition = jobs.transition.bind(jobs);
  jobs.transition = async (jobId, state, details) => {
    const current = await jobs.get(jobId);
    const mode = current ? failNextFailedTransition.get(current.idempotencyKey) : undefined;
    if (state === 'failed' && mode === 'before') {
      failNextFailedTransition.delete(current!.idempotencyKey);
      throw new Error('TEST_FAILURE_BEFORE_FAILED_JOB_COMMIT');
    }
    if (state === 'failed' && mode === 'reconcile') {
      failNextFailedTransition.delete(current!.idempotencyKey);
      await transition(jobId, 'reconciliation-required');
      throw new Error('TEST_JOB_ENTERED_RECONCILIATION_BARRIER');
    }
    const result = await transition(jobId, state, details);
    if (state === 'failed' && mode === 'after') {
      failNextFailedTransition.delete(current!.idempotencyKey);
      throw new Error('TEST_FAILURE_AFTER_FAILED_JOB_COMMIT');
    }
    return result;
  };
  const compositionArtifacts = new LocalArtifactStore(path.join(root, 'artifacts'));
  const executionAuthorityRoot = await initializeAuthority(root);
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore: compositionArtifacts,
    jobStore: jobs,
    approvalStore: approvals,
    claimJournal,
    executionAuthorityRoot, dataRoot, pairingSecret: PAIRING_SECRET, approvalHmacKey: APPROVAL_KEY,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));
  const endpoint = `${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`;
  const invalidProfile = await fetch(`${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}`, {
    method: 'PATCH', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: plan.version, compositionProfileRef: {
      ...OVERFLOW_SAFE_V1_PROFILE_REF, profileContentSha256: '0'.repeat(64),
    } }),
  });
  assert.equal(invalidProfile.status, 422);
  assert.equal((await invalidProfile.json() as { error: string }).error, 'INVALID_COMPOSITION_PROFILE_REF');
  assert.deepEqual(repository.getIssuePlan(plan.planId)?.compositionProfileRef, OVERFLOW_SAFE_V1_PROFILE_REF);
  const mismatchUnsigned = {
    ...unsigned,
    idempotencyKey: 'r24-overflow-route-preflight-mismatch-001',
    profileRef: { ...OVERFLOW_SAFE_V1_PROFILE_REF, profileContentSha256: '0'.repeat(64) },
  };
  const mismatchRequest = { ...mismatchUnsigned, proposalDigest: await digestIssueCompositionProposal(mismatchUnsigned) };
  const mismatchResponse = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(mismatchRequest),
  });
  assert.equal(mismatchResponse.status, 422);
  const mismatchBody = await mismatchResponse.json() as { error: string; refusalCode?: string };
  assert.match(mismatchBody.error, /^COMPOSITION_PROFILE_PREFLIGHT_INVALID:/);
  assert.equal(mismatchBody.refusalCode, undefined);
  assert.equal(repository.listIssueCompositions(project.projectId).length, 0);
  const post = () => fetch(endpoint, { method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  const response = await post();
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as {
    composition: { compositionId: string; derivativeSha256: string; producerBinding: { profileRef: typeof OVERFLOW_SAFE_V1_PROFILE_REF; sourceTextHash: string; frameAssignmentsHash: string; typographyHash: string; overflowLayoutSha256: string; totalPagesUsed: number; totalFramesUsed: number; paragraphCount: number; characterCount: number } };
    idmlDownloadUrl: string;
  };
  assert.equal(body.composition.derivativeSha256, '27508870fa87ec552bbf13a518d087cf18a1500524285281a763467906312139');
  assert.deepEqual(body.composition.producerBinding.profileRef, OVERFLOW_SAFE_V1_PROFILE_REF);
  assert.equal(body.composition.producerBinding.overflowLayoutSha256, '078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a');
  assert.equal(body.composition.producerBinding.sourceTextHash, '539b0895b0f09f736621cce88f66b2e5e8531f7e28f508f7bc74fdd210774a23');
  assert.equal(body.composition.producerBinding.frameAssignmentsHash, 'c9363129794a665ec4ff93dc3a796b937ceec10d417f996e69af84e01e117faa');
  assert.equal(body.composition.producerBinding.typographyHash, '4a234c7fe4963c70532902cf21eeeb4dc97a74b8abb938958e09d8e2c6afdd67');
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V1_PROFILE_CONTENT));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.marginsPt));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.insetPt));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V1_PROFILE_CONTENT.geometry));
  assert.equal(await sha256Utf8NfcJson(OVERFLOW_SAFE_V1_PROFILE_CONTENT), OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256);
  assert.equal(body.composition.producerBinding.totalPagesUsed, 3);
  assert.equal(body.composition.producerBinding.totalFramesUsed, 3);
  assert.equal(body.composition.producerBinding.paragraphCount, 20);
  assert.equal(body.composition.producerBinding.characterCount, 9504);

  const downloaded = await fetch(`${target.baseUrl}${body.idmlDownloadUrl}`);
  assert.equal(downloaded.status, 200);
  const output = Buffer.from(await downloaded.arrayBuffer());
  assert.equal(createHash('sha256').update(output).digest('hex'), body.composition.derivativeSha256);
  const outputReport = await inspectIdmlBuffer(output, { fileId: 'r24-output', fileName: 'r24-output.idml' });
  assert.equal(outputReport.counts.pages, 3);
  const flow = analyzeStoryFlows(outputReport).find((item) => item.storyId === pair.targetStoryId);
  assert.ok(flow && flow.status === 'verified-structural-chain');
  assert.equal(flow.orderedFrameIds.length, 3);
  assert.equal(flow.pageIds.length, 3);
  const outputStory = outputReport.stories.find((item) => item.storyId === pair.targetStoryId)!;
  const zip = await JSZip.loadAsync(output);
  const paragraphs = extractStoryParagraphsFromXml(await zip.file(outputStory.filePath)!.async('string'));
  assert.equal(paragraphs.length, 20);
  assert.equal(paragraphs.reduce((total, paragraph) => total + paragraph.text.length, 0), 9504);
  assert.equal(paragraphs.map((paragraph) => paragraph.text).join(''), docx.article.segments.map((segment) => segment.text).join(''));
  assert.ok(paragraphs.every((paragraph, index) => paragraph.paragraphStyleId === styleForRole(docx.article!.segments[index]!.role)));
  assert.deepEqual(repository.getFileBuffer(layout.file.fileId), pair.baseIdmlBuffer);
  assert.deepEqual(repository.getFileBuffer(docx.file.fileId), pair.docxBuffer);

  const replay = await post();
  assert.equal(replay.status, 201, await replay.clone().text());
  const replayBody = await replay.json() as { composition: { compositionId: string; derivativeSha256: string; producerBinding: unknown } };
  assert.equal(replayBody.composition.compositionId, body.composition.compositionId);
  assert.equal(replayBody.composition.derivativeSha256, body.composition.derivativeSha256);
  assert.deepEqual(replayBody.composition.producerBinding, body.composition.producerBinding);
  const persisted = await fetch(`${target.baseUrl}/api/compositions/${encodeURIComponent(body.composition.compositionId)}?projectId=${encodeURIComponent(project.projectId)}`);
  assert.equal(persisted.status, 200, await persisted.clone().text());
  const persistedBody = await persisted.json() as { composition: { producerBinding: unknown } };
  assert.deepEqual(persistedBody.composition.producerBinding, body.composition.producerBinding);

  const pairing = await fetch(`${target.baseUrl}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  });
  assert.equal(pairing.status, 200);
  const cookie = pairing.headers.get('set-cookie')!.split(';', 1)[0]!;
  const activeFrame = layout.idmlReport.textFrames.find((item) => item.parentStoryId === pair.targetStoryId)!;
  const operation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'r37-overflow-native-binding-op-1',
    documentFingerprint: layout.idmlReport.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: pair.targetStoryId, frameId: activeFrame.frameId },
    sourceArticleId: docx.article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: layout.file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };
  const legacy = await fetch(`${target.baseUrl}/api/operations/approvals`, {
    method: 'POST', headers: { Origin: target.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: layout.file.fileId, operation, planId: plan.planId,
      expectedVersion: plan.version, nativePublish: true, compositionId: body.composition.compositionId }),
  });
  assert.equal(legacy.status, 409);
  assert.equal((await legacy.json() as { error: string }).error, 'EXECUTION_AUTHORITY_REQUIRED');
  const overflowLayoutJson = await syntheticOverflowLayout({
    report: layout.idmlReport, storyId: pair.targetStoryId, sourceSha256: layout.file.sha256,
    planVersion: plan.version, docx: pair.docxBuffer, articleId: docx.article.articleId, sourceFileId: docx.file.fileId,
  });
  assert.equal(createHash('sha256').update(overflowLayoutJson).digest('hex'), body.composition.producerBinding.overflowLayoutSha256);
  const scopeRequest = {
    compositionId: body.composition.compositionId, fileId: layout.file.fileId, planId: plan.planId,
    expectedVersion: plan.version, operation, overflowLayoutJson };
  const { saved: authoritySaved, post: authorityPost, run } = await exerciseAuthority(target.baseUrl, cookie, scopeRequest);
  const expectedProducerDigest = await sha256Utf8NfcJson(body.composition.producerBinding);
  assert.equal(authoritySaved.scope.approvalScope.nativeProducerBindingSha256, expectedProducerDigest);
  const originalGetComposition = repository.getIssueComposition.bind(repository);
  const originalComposition = originalGetComposition(body.composition.compositionId);
  assert.ok(originalComposition && 'producerBinding' in originalComposition && originalComposition.producerBinding);
  const inconsistentComposition = IssueCompositionRecordV2Schema.parse({
    ...originalComposition,
    producerBinding: { ...originalComposition.producerBinding, sourceTextHash: 'f'.repeat(64) },
  });
  repository.getIssueComposition = (id) => id === body.composition.compositionId
    ? inconsistentComposition : originalGetComposition(id);
  try {
    const tampered = await authorityPost('create-run', { scopeRequest: { ...scopeRequest, productionRunId: 'r37-tampered-run' } });
    assert.ok(tampered.status >= 400, await tampered.clone().text());
    const status = await authorityPost('status', { runId: run.runId });
    assert.equal(status.status, 200);
    const frozen = await status.json() as { scope: { approvalScope: Record<string, unknown> } };
    assert.equal(frozen.scope.approvalScope.nativeProducerBindingSha256, expectedProducerDigest);
  } finally {
    repository.getIssueComposition = originalGetComposition;
  }

  const refusalUnsigned = {
    ...unsigned,
    idempotencyKey: 'r24-overflow-route-refusal-001',
    articles: [{
      ...unsigned.articles[0]!,
      roleStyleMappings: roleStyleMappings.map((mapping, index) => index === 0
        ? { ...mapping, paragraphStyleId: 'ParagraphStyle/DoesNotExist' }
        : mapping),
    }],
  };
  const refusalRequest = { ...refusalUnsigned, proposalDigest: await digestIssueCompositionProposal(refusalUnsigned) };
  const refusalPost = () => fetch(endpoint, { method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(refusalRequest) });
  const [refused, ...initialConcurrentRefusals] = await Promise.all([refusalPost(), refusalPost(), refusalPost()]);
  assert.ok(refused);
  assert.equal(refused.status, 422);
  const refusalBody = await refused.json() as { error: string; refusalCode: string };
  assert.equal(refusalBody.error, 'COMPOSITION_REFUSED');
  assert.match(refusalBody.refusalCode, /^OVERFLOW_STYLE_MAPPING_UNRESOLVED:/);
  for (const result of initialConcurrentRefusals) {
    assert.equal(result.status, 422);
    assert.equal((await result.json() as { refusalCode: string }).refusalCode, refusalBody.refusalCode);
  }
  const refusalRecord = repository.listIssueCompositions(project.projectId).find((record) => record.refusalCode === refusalBody.refusalCode);
  assert.ok(refusalRecord, JSON.stringify(repository.listIssueCompositions(project.projectId)));
  assert.equal(refusalRecord.lifecycleStatus, 'failed');
  assert.equal(refusalRecord.classification, 'composition-refused');
  assert.equal(refusalRecord.derivativeArtifactId, undefined);
  assert.equal(refusalRecord.qcArtifactId, undefined);
  const refusalReplay = await refusalPost();
  assert.equal(refusalReplay.status, 422);
  const refusalReplayBody = await refusalReplay.json() as { refusalCode: string };
  assert.equal(refusalReplayBody.refusalCode, refusalBody.refusalCode);
  const concurrentRefusals = await Promise.all([refusalPost(), refusalPost(), refusalPost()]);
  for (const result of concurrentRefusals) {
    assert.equal(result.status, 422);
    assert.equal((await result.json() as { refusalCode: string }).refusalCode, refusalBody.refusalCode);
  }
  assert.equal((await compositionArtifacts.list()).filter((item) => item.jobId === refusalRecord.jobId &&
    (item.kind === 'derivative' || item.kind === 'report')).length, 0);

  const makeFaultedRefusalRequest = async (idempotencyKey: string) => {
    const faultedUnsigned = { ...refusalUnsigned, idempotencyKey };
    return { ...faultedUnsigned, proposalDigest: await digestIssueCompositionProposal(faultedUnsigned) };
  };
  const preCommitRequest = await makeFaultedRefusalRequest('r24-overflow-refusal-precommit-001');
  failNextFailedTransition.set(preCommitRequest.idempotencyKey, 'before');
  const preCommitResponse = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(preCommitRequest),
  });
  assert.equal(preCommitResponse.status, 422);
  assert.match((await preCommitResponse.json() as { error: string }).error, /^COMPOSITION_REFUSAL_PERSISTENCE_UNCERTAIN:/);
  const preCommitRecord = repository.listIssueCompositions(project.projectId).find((record) => record.requestDigest === preCommitRequest.proposalDigest);
  assert.ok(preCommitRecord);
  assert.equal(preCommitRecord.lifecycleStatus, 'running');
  const preCommitJob = await jobs.get(preCommitRecord.jobId);
  assert.equal(preCommitJob?.state, 'running');
  const preCommitReplay = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(preCommitRequest),
  });
  assert.equal(preCommitReplay.status, 422);
  assert.equal((await preCommitReplay.json() as { error: string }).error, 'COMPOSITION_REFUSED');
  assert.equal((await jobs.get(preCommitRecord.jobId))?.state, 'failed');
  assert.equal(repository.getIssueComposition(preCommitRecord.compositionId)?.lifecycleStatus, 'failed');

  const postCommitRequest = await makeFaultedRefusalRequest('r24-overflow-refusal-postcommit-001');
  failNextFailedTransition.set(postCommitRequest.idempotencyKey, 'after');
  const postCommitResponse = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(postCommitRequest),
  });
  assert.equal(postCommitResponse.status, 422);
  assert.equal((await postCommitResponse.json() as { error: string }).error, 'COMPOSITION_REFUSED');
  const postCommitRecord = repository.listIssueCompositions(project.projectId).find((record) => record.requestDigest === postCommitRequest.proposalDigest);
  assert.ok(postCommitRecord);
  assert.equal(postCommitRecord.lifecycleStatus, 'failed');
  assert.equal((await jobs.get(postCommitRecord.jobId))?.state, 'failed');

  const barrierRequest = await makeFaultedRefusalRequest('r24-overflow-refusal-barrier-001');
  failNextFailedTransition.set(barrierRequest.idempotencyKey, 'reconcile');
  const barrierResponse = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(barrierRequest),
  });
  assert.equal(barrierResponse.status, 422);
  assert.match((await barrierResponse.json() as { error: string }).error, /^COMPOSITION_REFUSAL_PERSISTENCE_UNCERTAIN:/);
  const barrierRecord = repository.listIssueCompositions(project.projectId).find((record) => record.requestDigest === barrierRequest.proposalDigest);
  assert.ok(barrierRecord);
  assert.equal(barrierRecord.lifecycleStatus, 'reconciliation-required');
  assert.equal((await jobs.get(barrierRecord.jobId))?.state, 'reconciliation-required');
  const barrierReplay = await fetch(endpoint, {
    method: 'POST', headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(barrierRequest),
  });
  assert.equal(barrierReplay.status, 422);
  assert.match((await barrierReplay.json() as { error: string }).error, /^COMPOSITION_REFUSAL_REQUIRES_OPERATOR_RECONCILIATION$/);
  assert.equal(repository.getIssueComposition(barrierRecord.compositionId)?.lifecycleStatus, 'reconciliation-required');
  assert.equal((await jobs.get(barrierRecord.jobId))?.state, 'reconciliation-required');
});

async function buildCenteredMarginTemplateIdml(marginPt: number): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const spreadPath = 'Spreads/Spread_u101.xml';
  const spreadXml = await zip.file(spreadPath)!.async('string');
  const pageWidth = 612;
  const pageHeight = 792;
  const halfPageW = pageWidth / 2;
  const halfPageH = pageHeight / 2;
  const halfFrameW = halfPageW - marginPt;
  const halfFrameH = halfPageH - marginPt;

  const centeredPageXml =
    `<Page Self="p12" Name="12" AppliedMaster="u_master_A" GeometricBounds="0 0 ${pageHeight} ${pageWidth}" ItemTransform="1 0 0 1 -${halfPageW} -${halfPageH}"/>`;
  const centeredFrameXml =
    `<TextFrame Self="tf_headline_12" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" ItemTransform="1 0 0 1 0 0" AppliedObjectStyle="ObjectStyle/TextFrame_Baslik">` +
    `<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>` +
    `<PathPointType Anchor="-${halfFrameW} -${halfFrameH}" LeftDirection="-${halfFrameW} -${halfFrameH}" RightDirection="-${halfFrameW} -${halfFrameH}"/>` +
    `<PathPointType Anchor="-${halfFrameW} ${halfFrameH}" LeftDirection="-${halfFrameW} ${halfFrameH}" RightDirection="-${halfFrameW} ${halfFrameH}"/>` +
    `<PathPointType Anchor="${halfFrameW} ${halfFrameH}" LeftDirection="${halfFrameW} ${halfFrameH}" RightDirection="${halfFrameW} ${halfFrameH}"/>` +
    `<PathPointType Anchor="${halfFrameW} -${halfFrameH}" LeftDirection="${halfFrameW} -${halfFrameH}" RightDirection="${halfFrameW} -${halfFrameH}"/>` +
    `</PathPointArray></GeometryPathType></PathGeometry></Properties>` +
    `<TextFramePreference TextColumnCount="1"/></TextFrame>`;

  const nextSpreadXml = spreadXml
    .replace(/<Page Self="p12"[^>]*\/>/, centeredPageXml)
    .replace(/<TextFrame Self="tf_headline_12"[\s\S]*?<\/TextFrame>/, centeredFrameXml);
  assert.notEqual(nextSpreadXml, spreadXml);
  zip.file(spreadPath, nextSpreadXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildForcedBreakOverflowDocx(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const repeatedBody = 'İstanbul dergi sayfa düzeni için uzun paragraf metni. '.repeat(12).trim();
  const paragraphsXml = [
    `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Başlık Satırı</w:t><w:br/><w:t>İkinci Satır</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>İlk satır metni</w:t><w:cr/><w:t>Zorunlu satır sonu sonrası ${repeatedBody}</w:t></w:r></w:p>`,
    ...Array.from({ length: 14 }, (_, idx) =>
      `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Paragraf ${idx + 3}: ${repeatedBody}</w:t></w:r></w:p>`
    ),
  ].join('');
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphsXml +
    '</w:body></w:document>';
  zip.file('word/document.xml', documentXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('overflow-safe-v1 hash remains frozen from main while overflow-safe-v2 preserves centered geometry, expands 36pt/48pt templates, and accepts forced line breaks', async (t) => {
  // 1. Freeze guarantee: v1 SHA-256 must remain byte-for-byte identical to main.
  assert.equal(
    OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256,
    '51caf9d55ec363950dad656c51b9388a7293f444ebbb6988dc76bf074113dd85',
    'OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256 must remain unchanged from main'
  );
  assert.equal(OVERFLOW_SAFE_V2_PROFILE_CONTENT.profileId, 'overflow-safe-v2');
  assert.equal(OVERFLOW_SAFE_V2_PROFILE_CONTENT.profileVersion, 2);
  assert.equal(OVERFLOW_SAFE_V2_PROFILE_CONTENT.marginPolicy, 'derive-from-inspected-initial-frame-v2');
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V2_PROFILE_CONTENT));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V2_PROFILE_CONTENT.typography));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V2_PROFILE_CONTENT.typography.marginsPt));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V2_PROFILE_CONTENT.typography.insetPt));
  assert.ok(Object.isFrozen(OVERFLOW_SAFE_V2_PROFILE_CONTENT.geometry));
  assert.equal(await sha256Utf8NfcJson(OVERFLOW_SAFE_V2_PROFILE_CONTENT), OVERFLOW_SAFE_V2_PROFILE_REF.profileContentSha256);

  // 2. Strict fail-closed validation on mismatched/tampered v1 and v2 profile refs.
  assert.equal(resolveOverflowSafeProfile(OVERFLOW_SAFE_V1_PROFILE_REF), OVERFLOW_SAFE_V1_PROFILE_CONTENT);
  assert.equal(resolveOverflowSafeProfile(OVERFLOW_SAFE_V2_PROFILE_REF), OVERFLOW_SAFE_V2_PROFILE_CONTENT);
  for (const invalidRef of [
    { ...OVERFLOW_SAFE_V1_PROFILE_REF, profileContentSha256: OVERFLOW_SAFE_V2_PROFILE_REF.profileContentSha256 },
    { ...OVERFLOW_SAFE_V2_PROFILE_REF, profileContentSha256: OVERFLOW_SAFE_V1_PROFILE_REF.profileContentSha256 },
    { ...OVERFLOW_SAFE_V2_PROFILE_REF, profileVersion: 1 },
    { ...OVERFLOW_SAFE_V1_PROFILE_REF, profileVersion: 2 },
    { ...OVERFLOW_SAFE_V2_PROFILE_REF, profileContentSha256: '0'.repeat(64) },
  ]) {
    assert.throws(
      () => resolveOverflowSafeProfile(invalidRef),
      (error: unknown) => error instanceof CompositionRefusalError && error.refusalCode === 'COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED'
    );
  }

  // 3. Test 36pt and 48pt centered-origin templates with forced line breaks (<w:br/> and <w:cr/>).
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-overflow-v2-')));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'repo'));
  t.after(async () => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Overflow V2 Test', publicationTitle: 'Overflow V2 Test' });
  const forcedBreakDocxBytes = await buildForcedBreakOverflowDocx();
  const docx = await repository.ingestBuffer(project.projectId, 'forced-breaks.docx', forcedBreakDocxBytes, false);
  assert.ok(docx.article);
  const compiledForcedBreaks = await compileDocxFidelity(forcedBreakDocxBytes, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const forcedBreaksLossReportDigest = computeDocxLossReportDigest(compiledForcedBreaks.lossReport);

  for (const marginPt of [36, 48] as const) {
    const templateBytes = await buildCenteredMarginTemplateIdml(marginPt);
    const layoutFile = await repository.ingestBuffer(project.projectId, `centered-${marginPt}pt.idml`, templateBytes, false);
    assert.ok(layoutFile.idmlReport);

    const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
      role,
      paragraphStyleId: role === 'headline' || role === 'heading' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
    }));

    const unsignedV2 = {
      schemaVersion: SCHEMA_VERSION,
      projectId: project.projectId,
      idmlSourceFileId: layoutFile.file.fileId,
      idmlSourceSha256: layoutFile.file.sha256,
      planId: `plan-v2-${marginPt}`,
      planVersion: 1,
      mode: 'single' as const,
      producer: 'overflow-safe-v2' as const,
      profileRef: OVERFLOW_SAFE_V2_PROFILE_REF,
      articles: [{
        articleId: docx.article.articleId,
        docxFileId: docx.file.fileId,
        docxSha256: docx.file.sha256,
        targetStoryId: 'u201',
        lossReportDigest: forcedBreaksLossReportDigest,
        roleStyleMappings,
        blocks: docx.article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      }],
      idempotencyKey: `v2-centered-${marginPt}pt-001`,
    };
    const requestV2 = { ...unsignedV2, proposalDigest: await digestIssueCompositionProposal(unsignedV2) };

    // Cross-profile producer/profileRef mismatch must fail closed with COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED.
    await assert.rejects(
      () => composeOverflowSafe({
        request: { ...requestV2, profileRef: OVERFLOW_SAFE_V1_PROFILE_REF },
        sourceIdmlBytes: templateBytes,
        article: docx.article!,
        sourceDocxBytes: forcedBreakDocxBytes,
      }),
      (error: unknown) => error instanceof CompositionRefusalError && error.refusalCode === 'COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED'
    );

    const result = await composeOverflowSafeV2({
      request: requestV2,
      sourceIdmlBytes: templateBytes,
      article: docx.article,
      sourceDocxBytes: forcedBreakDocxBytes,
    });

    assert.equal(result.producerBinding.producer, 'overflow-safe-v2');
    assert.deepEqual(result.producerBinding.profileRef, OVERFLOW_SAFE_V2_PROFILE_REF);
    assert.ok(result.totalPagesUsed >= 2, `${marginPt}pt template must expand across continuation pages`);
    assert.ok(result.totalFramesUsed >= 2, `${marginPt}pt template must create continuation frames`);

    // Verify centered initial frame XML geometry is preserved verbatim.
    const outZip = await JSZip.loadAsync(result.buffer);
    const outSpreadXml = await outZip.file('Spreads/Spread_u101.xml')!.async('string');
    const outInitialFrame = outSpreadXml.match(/<TextFrame Self="tf_headline_12"[\s\S]*?<\/TextFrame>/)?.[0];
    assert.ok(outInitialFrame, 'initial frame must exist in output spread');
    const halfFrameW = 306 - marginPt;
    const halfFrameH = 396 - marginPt;
    assert.ok(outInitialFrame.includes('ItemTransform="1 0 0 1 0 0"'), 'initial frame ItemTransform must remain untouched');
    assert.ok(
      outInitialFrame.includes(`Anchor="-${halfFrameW} -${halfFrameH}"`),
      `initial frame centered PathGeometry (-${halfFrameW}, -${halfFrameH}) must remain untouched`
    );
    assert.ok(
      outInitialFrame.includes(`Anchor="${halfFrameW} ${halfFrameH}"`),
      `initial frame centered PathGeometry (${halfFrameW}, ${halfFrameH}) must remain untouched`
    );

    // Verify forced line breaks (<w:br/> and <w:cr/>) survive as U+2028 in output Story XML.
    const outStoryXml = await outZip.file('Stories/Story_u201.xml')!.async('string');
    const paragraphs = extractStoryParagraphsFromXml(outStoryXml);
    assert.equal(paragraphs[0]!.text, 'Başlık Satırı\u2028İkinci Satır');
    assert.ok(paragraphs[1]!.text.startsWith('İlk satır metni\u2028Zorunlu satır sonu sonrası '));
  }

  // 4. Verify overflow-safe-v2 end-to-end through the HTTP compose-idml route.
  const template36Bytes = await buildCenteredMarginTemplateIdml(36);
  const layout36 = await repository.ingestBuffer(project.projectId, 'route-centered-36pt.idml', template36Bytes, false);
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const basePlan = snapshot.issuePlans[0]!;
  const planV2 = {
    ...basePlan,
    version: basePlan.version + 1,
    updatedAt: new Date().toISOString(),
    compositionProfileRef: OVERFLOW_SAFE_V2_PROFILE_REF,
    articles: [{
      articleId: docx.article.articleId,
      position: 1,
      sectionLabel: 'Overflow V2 Route',
      archetypeCandidates: ['synthetic-source-grounded'],
      estimatedPages: { min: 1, max: 4, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: layout36.file.fileId,
      targetStoryId: 'u201',
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(planV2);

  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  const approvals = new LocalApprovalStore(path.join(root, 'runtime', 'approval-records.json'));
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'runtime', 'approval-claims'), { approvalStorePath: approvals.getStoragePath() });
  const compositionArtifacts = new LocalArtifactStore(path.join(root, 'artifacts'));
  const executionAuthorityRoot = await initializeAuthority(root);
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore: compositionArtifacts,
    jobStore: jobs,
    approvalStore: approvals,
    claimJournal,
    executionAuthorityRoot,
    dataRoot: path.join(root, 'runtime'),
    pairingSecret: PAIRING_SECRET,
    approvalHmacKey: APPROVAL_KEY,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));

  const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
    role,
    paragraphStyleId: role === 'headline' || role === 'heading' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
  }));
  const routeUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: layout36.file.fileId,
    idmlSourceSha256: layout36.file.sha256,
    planId: planV2.planId,
    planVersion: planV2.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v2' as const,
    profileRef: OVERFLOW_SAFE_V2_PROFILE_REF,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: 'u201',
      lossReportDigest: forcedBreaksLossReportDigest,
      roleStyleMappings,
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'v2-route-36pt-001',
  };
  const routeRequest = { ...routeUnsigned, proposalDigest: await digestIssueCompositionProposal(routeUnsigned) };
  const routeResponse = await fetch(`${target.baseUrl}/api/issue-plans/${encodeURIComponent(planV2.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(routeRequest),
  });
  assert.equal(routeResponse.status, 201, await routeResponse.clone().text());
  const routeBody = await routeResponse.json() as {
    composition: { producer: string; producerBinding: { producer: string; profileRef: typeof OVERFLOW_SAFE_V2_PROFILE_REF; totalPagesUsed: number } };
  };
  assert.equal(routeBody.composition.producer, 'overflow-safe-v2');
  assert.equal(routeBody.composition.producerBinding.producer, 'overflow-safe-v2');
  assert.deepEqual(routeBody.composition.producerBinding.profileRef, OVERFLOW_SAFE_V2_PROFILE_REF);
  assert.ok(routeBody.composition.producerBinding.totalPagesUsed >= 2);
});

