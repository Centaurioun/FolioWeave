import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import JSZip from 'jszip';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  canonicalizeUtf8NfcJson,
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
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
    const app = await createAppServer({
      projectRepository: repo,
      artifactStore: new LocalArtifactStore(artifactRoot),
      jobStore: new NativeJobStore(jobRoot),
      dataRoot,
      pairingSecret: PAIRING_SECRET,
      approvalHmacKey: APPROVAL_KEY,
    });
    const target = await listen(app);
    t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));
    return target;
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
    nativeAdmissionClaim: { jobId: string; sourceSha256: string; sourceDocxSha256: string; composedIdmlSha256: string };
  };
  assert.equal(issuance.nativeAdmissionClaim.sourceSha256, importedLayout.file.sha256);
  assert.equal(issuance.nativeAdmissionClaim.sourceDocxSha256, imported[0]!.file.sha256);
  assert.equal(issuance.nativeAdmissionClaim.composedIdmlSha256, body.composition.derivativeSha256);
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
