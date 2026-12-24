import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import JSZip from 'jszip';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer, buildTurkishMultiPageSyntheticPair } from '../packages/fixtures/src/index.ts';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  IssueCompositionRecordV2Schema,
  canonicalizeUtf8NfcJson,
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { OVERFLOW_SAFE_V1_PROFILE_CONTENT, OVERFLOW_SAFE_V1_PROFILE_REF } from '../src/server/overflow-composition-profile.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ApprovalClaimJournal, sha256Utf8NfcJson } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { createDurableAdmissionClaimVerifier } from '../src/server/native-admission-verifier.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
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

async function makeRechainedClaimJournal(
  sourceRoot: string,
  claimId: string,
  mutate: (event: Record<string, unknown>, isLastClaimEvent: boolean) => void,
): Promise<string> {
  const source = await readFile(path.join(sourceRoot, 'approval-claims.journal'), 'utf8');
  const events = source.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  const claimEvents = events.filter((event) => event.claimId === claimId);
  assert.ok(claimEvents.length >= 2, 'fixture claim must have a multi-event durable history');
  const lastClaimEvent = claimEvents.at(-1);
  let previousDigest = '0'.repeat(64);
  const lines = events.map((event) => {
    delete event.digest;
    event.previousDigest = previousDigest;
    if (event.claimId === claimId) mutate(event, event === lastClaimEvent);
    const digest = sha256Utf8NfcJson(event);
    previousDigest = digest;
    return JSON.stringify({ ...event, digest });
  });
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-claim-journal-attack-'));
  await writeFile(path.join(root, 'approval-claims.journal'), `${lines.join('\n')}\n`, { mode: 0o600 });
  return root;
}

test('three-article Composer API writes one derivative, reopens after restart, and reuses idempotent artifacts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-three-article-composition-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'projects');
  const artifactRoot = path.join(root, 'artifacts');
  const jobRoot = path.join(root, 'jobs');
  const dataRoot = path.join(root, 'runtime');
  const repository = new ProjectRepository(projectRoot);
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

  const articles = imported.map((item, i) => ({
    articleId: item.article!.articleId,
    docxFileId: item.file.fileId,
    docxSha256: item.file.sha256,
    targetStoryId: stories[i]!.storyId,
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
      dataRoot,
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

  const reopened = new ProjectRepository(projectRoot);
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
  const nativeRunId = 'native-authority-integration-run-1';
  const unauthorizedApproval = await fetch(`${reopenedServer.baseUrl}/api/operations/approvals`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: importedLayout.file.fileId, operation, planId: plan.planId, expectedVersion: plan.version,
      nativePublish: true, compositionId: body.composition.compositionId, idempotencyKey: nativeRunId }),
  });
  assert.equal(unauthorizedApproval.status, 401);

  const approvalResponse = await fetch(`${reopenedServer.baseUrl}/api/operations/approvals`, {
    method: 'POST',
    headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: importedLayout.file.fileId, operation, planId: plan.planId, expectedVersion: plan.version,
      nativePublish: true, compositionId: body.composition.compositionId, idempotencyKey: nativeRunId }),
  });
  assert.equal(approvalResponse.status, 201, await approvalResponse.clone().text());
  const createdApproval = await approvalResponse.json() as { approval: { approvalId: string; scope: { nativePublish: boolean; nativeCompositionId: string; nativeSourceDocxSha256: string; nativeComposedIdmlSha256: string } } };
  assert.equal(createdApproval.approval.scope.nativePublish, true);
  assert.equal(createdApproval.approval.scope.nativeCompositionId, body.composition.compositionId);
  assert.equal(createdApproval.approval.scope.nativeSourceDocxSha256, imported[0]!.file.sha256);
  assert.equal(createdApproval.approval.scope.nativeComposedIdmlSha256, body.composition.derivativeSha256);

  const admissionBody = {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    projectId: project.projectId,
    fileId: importedLayout.file.fileId,
    planId: plan.planId,
    expectedVersion: plan.version,
    approvalId: createdApproval.approval.approvalId,
    idempotencyKey: nativeRunId,
    nativePublish: true,
    compositionId: body.composition.compositionId,
    operation,
  };
  const wrongComposition = await fetch(`${reopenedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...admissionBody, compositionId: singleBody.composition.compositionId }),
  });
  assert.equal(wrongComposition.status, 422);
  const wrongBody = await wrongComposition.json() as { error: string; reason?: string; message?: string };
  assert.equal(wrongBody.error, 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED');
  assert.equal(wrongBody.reason, 'NATIVE_PUBLISH_SCOPE_MISMATCH');

  const wrongOperation = await fetch(`${reopenedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...admissionBody, operation: { ...operation, operationId: 'native-issuance-forged-operation' } }),
  });
  assert.equal(wrongOperation.status, 422);

  const admitted = await fetch(`${reopenedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(admissionBody),
  });
  assert.equal(admitted.status, 201, await admitted.clone().text());
  const issuance = await admitted.json() as {
    nativePublishingApproval: { signature: string; [key: string]: unknown };
    nativeAdmissionClaim: {
      claimId: string; jobId: string; approvalId: string; actorId: string; operationId: string;
      requestDigest: string; bindingDigest: string; operationDigest: string; resolvedTargetDigest: string;
      sourceArtifactId: string; sourceSha256: string; sourceDocxSha256: string; composedIdmlSha256: string;
      documentFingerprint: string; targetStoryId: string; expectedVersion: number; planVersion: number;
      outputScope: string; state: 'job_admitted'; mode?: 'mutate' | 'inspect' | 'compose-idml'; nativeAuthorityVersion?: 1 | 2;
      nativePublishScope: { compositionId: string; producer: 'existing-story-v1' | 'overflow-safe-v1'; nativeAuthorityContract: { contractId: string; contractVersion: number; schemaFingerprint: string }; sourceDocxSha256: string; composedIdmlSha256: string; runId: string; pdfExportPreset: string; producerBindingSha256?: string };
    };
  };
  assert.equal(issuance.nativeAdmissionClaim.sourceSha256, importedLayout.file.sha256);
  assert.equal(issuance.nativeAdmissionClaim.sourceDocxSha256, imported[0]!.file.sha256);
  assert.equal(issuance.nativeAdmissionClaim.composedIdmlSha256, body.composition.derivativeSha256);
  assert.equal(issuance.nativeAdmissionClaim.nativePublishScope.compositionId, body.composition.compositionId);
  assert.equal(issuance.nativeAdmissionClaim.nativePublishScope.producer, 'existing-story-v1');
  assert.equal(issuance.nativeAdmissionClaim.nativePublishScope.nativeAuthorityContract.contractVersion, 2);
  assert.equal(issuance.nativeAdmissionClaim.nativePublishScope.runId, nativeRunId);
  const durableVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: reopenedServer.claimJournal,
    approvalStore: reopenedServer.approvalStore,
    jobStore: reopenedServer.jobStore,
    authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
  });
  const verificationContext = {
    jobId: issuance.nativeAdmissionClaim.jobId,
    actorId: issuance.nativeAdmissionClaim.actorId,
    operationId: operation.operationId,
    sourceDocxSha256: imported[0]!.file.sha256,
    templateInddSha256: null,
    composedIdmlSha256: body.composition.derivativeSha256,
    documentFingerprint: importedLayout.idmlReport!.documentFingerprint,
    targetStoryId: stories[0]!.storyId,
    expectedVersion: plan.version,
    planVersion: plan.version,
    outputScope: issuance.nativeAdmissionClaim.outputScope,
  };
  await assert.doesNotReject(() => durableVerifier(issuance.nativeAdmissionClaim, verificationContext));
  const admittedRecord = await reopenedServer.claimJournal.getClaim(issuance.nativeAdmissionClaim.claimId);
  const admittedHistory = await reopenedServer.claimJournal.getClaimHistory(issuance.nativeAdmissionClaim.claimId);
  assert.equal(admittedRecord?.mode, 'mutate');
  assert.equal(admittedRecord?.nativeAuthorityVersion, 2);
  assert.ok(admittedHistory.length >= 2);
  assert.ok(admittedHistory.every((event) => event.mode === 'mutate' && event.nativeAuthorityVersion === 2));
  const reconstructedJournal = new ApprovalClaimJournal(reopenedServer.claimJournal.getRoot(), {
    approvalStorePath: reopenedServer.approvalStore.getStoragePath(),
  });
  await reconstructedJournal.load();
  const replayedRecord = await reconstructedJournal.getClaim(issuance.nativeAdmissionClaim.claimId);
  assert.equal(replayedRecord?.mode, 'mutate');
  assert.equal(replayedRecord?.nativeAuthorityVersion, 2);
  for (const changedBinding of [
    { ...issuance.nativeAdmissionClaim, requestDigest: 'a'.repeat(64) },
    { ...issuance.nativeAdmissionClaim, bindingDigest: 'b'.repeat(64) },
    { ...issuance.nativeAdmissionClaim, approvalId: 'forged-approval' },
    { ...issuance.nativeAdmissionClaim, jobId: 'forged-job' },
    { ...issuance.nativeAdmissionClaim, actorId: 'forged-actor' },
    { ...issuance.nativeAdmissionClaim, outputScope: `${issuance.nativeAdmissionClaim.outputScope}/forged` },
    { ...issuance.nativeAdmissionClaim, operationId: 'forged-operation' },
    { ...issuance.nativeAdmissionClaim, targetStoryId: 'forged-story' },
    { ...issuance.nativeAdmissionClaim, expectedVersion: issuance.nativeAdmissionClaim.expectedVersion + 1 },
    { ...issuance.nativeAdmissionClaim, planVersion: issuance.nativeAdmissionClaim.planVersion + 1 },
    { ...issuance.nativeAdmissionClaim, sourceDocxSha256: 'c'.repeat(64) },
    { ...issuance.nativeAdmissionClaim, composedIdmlSha256: 'd'.repeat(64) },
  ]) {
    await assert.rejects(() => durableVerifier(changedBinding, verificationContext));
  }
  for (const nativePublishScope of [
    { ...issuance.nativeAdmissionClaim.nativePublishScope, compositionId: 'other-composition' },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, sourceDocxSha256: 'e'.repeat(64) },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, composedIdmlSha256: 'f'.repeat(64) },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, runId: 'other-run' },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, pdfExportPreset: '[Press Quality]' },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, producer: 'overflow-safe-v1' as const, producerBindingSha256: '1'.repeat(64) },
    { ...issuance.nativeAdmissionClaim.nativePublishScope, nativeAuthorityContract: { ...issuance.nativeAdmissionClaim.nativePublishScope.nativeAuthorityContract, schemaFingerprint: '2'.repeat(64) } },
  ]) {
    await assert.rejects(
      () => durableVerifier({ ...issuance.nativeAdmissionClaim, nativePublishScope }, verificationContext),
      /native publishing claim does not match the persisted consumed approval scope/,
    );
  }
  const legacyClaim = Object.fromEntries(
    Object.entries(issuance.nativeAdmissionClaim).filter(([key]) => key !== 'nativePublishScope'),
  ) as typeof issuance.nativeAdmissionClaim;
  await assert.rejects(
    () => durableVerifier(legacyClaim, verificationContext),
    /native publishing claim does not match the persisted consumed approval scope/,
  );

  for (const [field, replacement] of [
    ['requestDigest', 'a'.repeat(64)],
    ['bindingDigest', 'b'.repeat(64)],
  ] as const) {
    const attackedRoot = await makeRechainedClaimJournal(
      reopenedServer.claimJournal.getRoot(),
      issuance.nativeAdmissionClaim.claimId,
      (event) => { event[field] = replacement; },
    );
    t.after(async () => rm(attackedRoot, { recursive: true, force: true }));
    const attackedJournal = new ApprovalClaimJournal(attackedRoot, {
      approvalStorePath: reopenedServer.approvalStore.getStoragePath(),
    });
    await attackedJournal.load();
    const attackedVerifier = createDurableAdmissionClaimVerifier({
      claimJournal: attackedJournal,
      approvalStore: reopenedServer.approvalStore,
      jobStore: reopenedServer.jobStore,
      authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
    });
    await assert.rejects(
      () => attackedVerifier(
        { ...issuance.nativeAdmissionClaim, [field]: replacement },
        verificationContext,
      ),
      /native publishing request or binding digest does not match persisted authority records/,
    );
  }

  const legacyJournalRoot = await makeRechainedClaimJournal(
    reopenedServer.claimJournal.getRoot(),
    issuance.nativeAdmissionClaim.claimId,
    (event) => {
      delete event.mode;
      delete event.nativeAuthorityVersion;
    },
  );
  t.after(async () => rm(legacyJournalRoot, { recursive: true, force: true }));
  const legacyJournal = new ApprovalClaimJournal(legacyJournalRoot, {
    approvalStorePath: reopenedServer.approvalStore.getStoragePath(),
  });
  await legacyJournal.load();
  const legacyPersistedVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: legacyJournal,
    approvalStore: reopenedServer.approvalStore,
    jobStore: reopenedServer.jobStore,
    authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
  });
  await assert.rejects(
    () => legacyPersistedVerifier(issuance.nativeAdmissionClaim, verificationContext),
    /native publishing claim does not match the persisted consumed approval scope/,
  );

  for (const mutateVersion of [false, true]) {
    const transitionAttackRoot = await makeRechainedClaimJournal(
      reopenedServer.claimJournal.getRoot(),
      issuance.nativeAdmissionClaim.claimId,
      (event, isLastClaimEvent) => {
        if (!isLastClaimEvent) return;
        if (mutateVersion) delete event.nativeAuthorityVersion;
        else event.mode = 'inspect';
      },
    );
    t.after(async () => rm(transitionAttackRoot, { recursive: true, force: true }));
    const transitionAttackJournal = new ApprovalClaimJournal(transitionAttackRoot, {
      approvalStorePath: reopenedServer.approvalStore.getStoragePath(),
    });
    await assert.rejects(
      () => transitionAttackJournal.load(),
      /immutable claim identity or bindingDigest changed across transition/,
    );
  }

  const originalApproval = await reopenedServer.approvalStore.get(issuance.nativeAdmissionClaim.approvalId);
  assert.ok(originalApproval);
  const nonNativeClaim = { ...admittedRecord!, nativeAuthorityVersion: 1 as const };
  const nonNativeApproval = { ...originalApproval, scope: { ...originalApproval.scope, nativePublish: false } };
  const nonNativeBinding = { ...issuance.nativeAdmissionClaim };
  delete (nonNativeBinding as { nativePublishScope?: unknown }).nativePublishScope;
  const nonNativeVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: {
      isPoisoned: () => false,
      getClaim: async () => nonNativeClaim,
    } as unknown as ApprovalClaimJournal,
    approvalStore: {
      isPoisoned: () => false,
      reload: async () => [],
      get: async () => nonNativeApproval,
    } as unknown as LocalApprovalStore,
    jobStore: reopenedServer.jobStore,
    authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
  });
  await assert.rejects(
    () => nonNativeVerifier(nonNativeBinding, verificationContext),
    /native publishing scope is not authorized by the consumed approval/,
  );

  const { signature, ...unsigned } = issuance.nativePublishingApproval;
  assert.equal(signature, createHmac('sha256', APPROVAL_KEY).update(canonicalizeUtf8NfcJson(unsigned)).digest('hex'));
  assert.ok(!JSON.stringify(issuance).includes(APPROVAL_KEY));
  assert.ok(!JSON.stringify(issuance).includes(PAIRING_SECRET));

  const replay = await fetch(`${reopenedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(admissionBody),
  });
  assert.equal(replay.status, 200, await replay.clone().text());
  const replayBody = await replay.json() as { nativePublishingApproval: { signature: string } };
  assert.equal(replayBody.nativePublishingApproval.signature, signature);
  const replayWithDifferentComposition = await fetch(`${reopenedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: reopenedServer.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...admissionBody, compositionId: singleBody.composition.compositionId }),
  });
  assert.equal(replayWithDifferentComposition.status, 409);
  assert.equal((await replayWithDifferentComposition.json() as { error: string }).error, 'ERR_IDEMPOTENCY_CONFLICT');

  const noKeyDataRoot = path.join(root, 'native-approval-key-unconfigured');
  const previousKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = path.join(noKeyDataRoot, 'intentionally-missing.key');
  let noKeyApp: Awaited<ReturnType<typeof createAppServer>>;
  try {
    noKeyApp = await createAppServer({ projectRepository: reopened, dataRoot: noKeyDataRoot,
      pairingSecret: PAIRING_SECRET, approvalHmacKey: '',
      artifactStore: new LocalArtifactStore(artifactRoot), jobStore: new NativeJobStore(jobRoot) });
  } finally {
    if (previousKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = previousKeyFile;
  }
  const noKeyServer = await listen(noKeyApp);
  t.after(() => new Promise<void>((resolve, reject) => noKeyServer.server.close((error) => error ? reject(error) : resolve())));
  const noKeyPairing = await fetch(`${noKeyServer.baseUrl}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: noKeyServer.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  });
  assert.equal(noKeyPairing.status, 200);
  const noKeyCookie = noKeyPairing.headers.get('set-cookie')!.split(';', 1)[0]!;
  const noKeyApproval = await fetch(`${noKeyServer.baseUrl}/api/operations/approvals`, {
    method: 'POST', headers: { Origin: noKeyServer.baseUrl, Cookie: noKeyCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: importedLayout.file.fileId, operation, planId: plan.planId, expectedVersion: plan.version,
      nativePublish: true, compositionId: body.composition.compositionId, idempotencyKey: 'native-authority-missing-key-run' }),
  });
  assert.equal(noKeyApproval.status, 201, await noKeyApproval.clone().text());
  const noKeyApprovalBody = await noKeyApproval.json() as { approval: { approvalId: string } };
  const noKeyAdmission = await fetch(`${noKeyServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: noKeyServer.baseUrl, Cookie: noKeyCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...admissionBody, approvalId: noKeyApprovalBody.approval.approvalId,
      idempotencyKey: 'native-authority-missing-key-run' }),
  });
  assert.notEqual(noKeyAdmission.status, 201);
  const noKeyFailure = await noKeyAdmission.json() as { error?: string; message?: string };
  assert.ok(`${noKeyFailure.error ?? ''} ${noKeyFailure.message ?? ''}`.includes('NATIVE_APPROVAL_ISSUANCE_DISABLED_KEY_NOT_CONFIGURED'));

  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = path.join(noKeyDataRoot, 'intentionally-missing.key');
  let keyedApp: Awaited<ReturnType<typeof createAppServer>>;
  try {
    keyedApp = await createAppServer({ projectRepository: reopened, dataRoot: noKeyDataRoot,
      pairingSecret: PAIRING_SECRET, approvalHmacKey: APPROVAL_KEY,
      artifactStore: new LocalArtifactStore(artifactRoot), jobStore: new NativeJobStore(jobRoot) });
  } finally {
    if (previousKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = previousKeyFile;
  }
  const keyedServer = await listen(keyedApp);
  t.after(() => new Promise<void>((resolve, reject) => keyedServer.server.close((error) => error ? reject(error) : resolve())));
  const keyedPairing = await fetch(`${keyedServer.baseUrl}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: keyedServer.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  });
  assert.equal(keyedPairing.status, 200);
  const keyedCookie = keyedPairing.headers.get('set-cookie')!.split(';', 1)[0]!;
  const retriedWithConfiguredKey = await fetch(`${keyedServer.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: keyedServer.baseUrl, Cookie: keyedCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...admissionBody, approvalId: noKeyApprovalBody.approval.approvalId,
      idempotencyKey: 'native-authority-missing-key-run' }),
  });
  assert.equal(retriedWithConfiguredKey.status, 201, await retriedWithConfiguredKey.clone().text());
});

test('Ruling 24 overflow-safe composition runs through the application route with frozen provenance', async (t) => {
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  assert.equal(pair.docxSha256, '0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7');
  assert.equal(pair.baseIdmlSha256, '23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351');

  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-r24-overflow-route-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'projects'));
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
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore: compositionArtifacts,
    jobStore: jobs,
    approvalStore: approvals,
    claimJournal,
    dataRoot: path.join(root, 'runtime'), pairingSecret: PAIRING_SECRET, approvalHmacKey: APPROVAL_KEY,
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
  const runId = 'r37-overflow-native-binding-run-1';
  const approvalResponse = await fetch(`${target.baseUrl}/api/operations/approvals`, {
    method: 'POST', headers: { Origin: target.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: layout.file.fileId, operation, planId: plan.planId, expectedVersion: plan.version,
      nativePublish: true, compositionId: body.composition.compositionId, idempotencyKey: runId }),
  });
  assert.equal(approvalResponse.status, 201, await approvalResponse.clone().text());
  const approvalBody = await approvalResponse.json() as { approval: { approvalId: string; scope: { nativeProducerBindingSha256?: string } } };
  const expectedProducerDigest = await sha256Utf8NfcJson(body.composition.producerBinding);
  assert.equal(approvalBody.approval.scope.nativeProducerBindingSha256, expectedProducerDigest);
  const admission = await fetch(`${target.baseUrl}/api/operations/admit`, {
    method: 'POST', headers: { Origin: target.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: project.projectId,
      fileId: layout.file.fileId,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: approvalBody.approval.approvalId,
      idempotencyKey: runId,
      nativePublish: true,
      compositionId: body.composition.compositionId,
      operation,
    }),
  });
  assert.equal(admission.status, 201, await admission.clone().text());
  const issuance = await admission.json() as {
    nativePublishingApproval: { producer: string; producerBindingSha256: string; nativeAuthorityContract: { contractId: string; contractVersion: number; schemaFingerprint: string } };
    nativeAdmissionClaim: {
      claimId: string; jobId: string; approvalId: string; actorId: string; operationId: string; requestDigest: string;
      bindingDigest: string; operationDigest: string; resolvedTargetDigest: string; sourceArtifactId: string;
      sourceSha256: string; sourceDocxSha256: string; composedIdmlSha256: string; documentFingerprint: string;
      targetStoryId: string; expectedVersion: number; planVersion: number; outputScope: string;
      state: 'job_admitted';
      nativePublishScope: {
        compositionId: string; producer: 'overflow-safe-v1'; sourceDocxSha256: string; composedIdmlSha256: string;
        runId: string; pdfExportPreset: string; producerBindingSha256: string;
        nativeAuthorityContract: { contractId: string; contractVersion: number; schemaFingerprint: string };
      };
    };
  };
  assert.equal(issuance.nativePublishingApproval.producer, 'overflow-safe-v1');
  assert.equal(issuance.nativePublishingApproval.producerBindingSha256, expectedProducerDigest);
  assert.equal(issuance.nativePublishingApproval.nativeAuthorityContract.contractId, NATIVE_AUTHORITY_CONTRACT_ID);
  assert.equal(issuance.nativePublishingApproval.nativeAuthorityContract.contractVersion, NATIVE_AUTHORITY_CONTRACT_VERSION);
  assert.equal(issuance.nativePublishingApproval.nativeAuthorityContract.schemaFingerprint, NATIVE_AUTHORITY_SCHEMA_FINGERPRINT);
  assert.deepEqual(issuance.nativeAdmissionClaim.nativePublishScope, {
    producer: 'overflow-safe-v1',
    nativeAuthorityContract: {
      contractId: NATIVE_AUTHORITY_CONTRACT_ID,
      contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
      schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
    },
    compositionId: body.composition.compositionId,
    sourceDocxSha256: docx.file.sha256,
    composedIdmlSha256: body.composition.derivativeSha256,
    producerBindingSha256: expectedProducerDigest,
    runId,
    pdfExportPreset: '[High Quality Print]',
  });
  const overflowVerifier = createDurableAdmissionClaimVerifier({
    claimJournal,
    approvalStore: approvals,
    jobStore: jobs,
    authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
  });
  const overflowContext = {
    jobId: issuance.nativeAdmissionClaim.jobId,
    actorId: issuance.nativeAdmissionClaim.actorId,
    operationId: operation.operationId,
    sourceDocxSha256: docx.file.sha256,
    templateInddSha256: null,
    composedIdmlSha256: body.composition.derivativeSha256,
    documentFingerprint: layout.idmlReport.documentFingerprint,
    targetStoryId: pair.targetStoryId,
    expectedVersion: plan.version,
    planVersion: plan.version,
    outputScope: issuance.nativeAdmissionClaim.outputScope,
  };
  await assert.doesNotReject(() => overflowVerifier(issuance.nativeAdmissionClaim, overflowContext));
  await assert.rejects(() => overflowVerifier({
    ...issuance.nativeAdmissionClaim,
    nativePublishScope: { ...issuance.nativeAdmissionClaim.nativePublishScope, producerBindingSha256: 'f'.repeat(64) },
  }, overflowContext));
  await assert.rejects(() => overflowVerifier({
    ...issuance.nativeAdmissionClaim,
    nativePublishScope: { ...issuance.nativeAdmissionClaim.nativePublishScope, producer: 'existing-story-v1' },
  }, overflowContext));
  const storedApproval = await approvals.get(issuance.nativeAdmissionClaim.approvalId);
  assert.ok(storedApproval);
  const substitutedDigest = 'f'.repeat(64);
  const substitutedApprovalStore = {
    isPoisoned: () => false,
    reload: async () => [],
    get: async () => ({ ...storedApproval, scope: { ...storedApproval.scope, nativeProducerBindingSha256: substitutedDigest } }),
  } as unknown as LocalApprovalStore;
  const substitutedVerifier = createDurableAdmissionClaimVerifier({
    claimJournal,
    approvalStore: substitutedApprovalStore,
    jobStore: jobs,
    authorizedOutputRoot: path.resolve('.local/artifacts/publishing'),
  });
  await assert.rejects(() => substitutedVerifier({
    ...issuance.nativeAdmissionClaim,
    nativePublishScope: { ...issuance.nativeAdmissionClaim.nativePublishScope, producerBindingSha256: substitutedDigest },
  }, overflowContext), /native publishing request or binding digest does not match persisted authority records/);

  const originalGetComposition = repository.getIssueComposition.bind(repository);
  const originalComposition = originalGetComposition(body.composition.compositionId);
  assert.ok(originalComposition && 'producerBinding' in originalComposition && originalComposition.producerBinding);
  const inconsistentComposition = IssueCompositionRecordV2Schema.parse({
    ...originalComposition,
    producerBinding: { ...originalComposition.producerBinding, sourceTextHash: substitutedDigest },
  });
  repository.getIssueComposition = (id) => id === body.composition.compositionId
    ? inconsistentComposition : originalGetComposition(id);
  try {
    const tamperedApproval = await fetch(`${target.baseUrl}/api/operations/approvals`, {
      method: 'POST', headers: { Origin: target.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: layout.file.fileId, operation, planId: plan.planId, expectedVersion: plan.version,
        nativePublish: true, compositionId: body.composition.compositionId, idempotencyKey: runId }),
    });
    assert.notEqual(tamperedApproval.status, 201);
    assert.match(await tamperedApproval.text(), /COMPOSITION_QC_REPORT_IDENTITY_MISMATCH/);
    const tamperedAdmission = await fetch(`${target.baseUrl}/api/operations/admit`, {
      method: 'POST', headers: { Origin: target.baseUrl, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION, schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: project.projectId, fileId: layout.file.fileId, planId: plan.planId, expectedVersion: plan.version,
        approvalId: approvalBody.approval.approvalId, idempotencyKey: runId, nativePublish: true,
        compositionId: body.composition.compositionId, operation }),
    });
    assert.notEqual(tamperedAdmission.status, 201);
    assert.match(await tamperedAdmission.text(), /COMPOSITION_QC_REPORT_IDENTITY_MISMATCH/);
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
