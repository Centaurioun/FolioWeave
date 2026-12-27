import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import test from 'node:test';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { digestIssueCompositionProposal, type IssueCompositionRequest } from '../packages/contracts/src/composition.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { computeDocxLossReportDigest, validateAndResolveCompiledArticle } from '../src/server/compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { IssueCompositionService, type IssueCompositionServiceDependencies } from '../src/server/issue-composition-service.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

async function uniqueDocx(index: number): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  let xml = await zip.file('word/document.xml')!.async('string');
  xml = xml.replace('İstanbul kıyısında yeni eşikler', `İstanbul kıyısında yeni eşikler ${index}`)
    .replace('İkinci paragraf:', `İkinci paragraf ${index}:`);
  if (index === 2) xml = xml.replace('w:pStyle w:val="Normal"', 'w:pStyle w:val="Quote"');
  if (index === 3) xml = xml.replace('w:pStyle w:val="Normal"', 'w:pStyle w:val="Subtitle"');
  zip.file('word/document.xml', xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const recoveryFaultCases = [
  { name: 'job-created-after-journal-append', jobFault: 'job-create-after-append', expectedDerivativeCount: 0, expectedQcCount: 0, expectedJobBeforeRestart: 'queued', expectedRecordBeforeRestart: null, composeCallsBeforeFailure: 0, composeCallsAfterRestart: 1 },
  { name: 'service-after-derivative', serviceFault: 'after-derivative', expectedQcCount: 0 },
  { name: 'artifact-visible-file-before-manifest', artifactFault: 'artifact-rename', expectedQcCount: 0, retryFailsClosed: true },
  { name: 'artifact-manifest-after-rename', artifactFault: 'manifest-after-rename', expectedQcCount: 0 },
  { name: 'service-after-qc', serviceFault: 'after-qc', expectedQcCount: 1 },
  { name: 'service-before-pending-record', serviceFault: 'before-pending-record', expectedQcCount: 1 },
  { name: 'service-after-pending-record', serviceFault: 'after-pending-record', expectedQcCount: 1 },
  { name: 'service-before-job-succeeded', serviceFault: 'before-job-succeeded', expectedQcCount: 1 },
  { name: 'job-succeeded-before-append', jobFault: 'job-transition-succeeded-before-append', expectedQcCount: 1 },
  { name: 'job-succeeded-after-append', jobFault: 'job-transition-succeeded-after-append', expectedQcCount: 1 },
  { name: 'service-after-job-succeeded', serviceFault: 'after-job-succeeded', expectedQcCount: 1 },
  { name: 'service-before-completed-record', serviceFault: 'before-completed-record', expectedQcCount: 1, expectedRecordBeforeRestart: 'artifacts-published' },
  { name: 'service-after-completed-record', serviceFault: 'after-completed-record', expectedQcCount: 1, expectedRecordBeforeRestart: 'completed' },
  { name: 'repository-completed-record-directory-sync', repositoryFault: 'manifest-directory-fsync', armAt: 'before-completed-record', expectedQcCount: 1, expectedRecordBeforeRestart: 'artifacts-published', completedAfterRestart: true },
] as const;

for (const scenario of recoveryFaultCases) test(`real composer and durable stores reconcile ${scenario.name}`, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-deterministic-recovery-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const artifactRoot = path.join(root, 'artifacts');
  const jobRoot = path.join(root, 'jobs');

  let repositoryFaultArmed = false;
  let failureInjected = false;
  const repository = await createLeasedTestProjectRepository(root, { fault: (point) => {
    if (!failureInjected && repositoryFaultArmed && 'repositoryFault' in scenario && point === scenario.repositoryFault) {
      failureInjected = true;
      throw new Error(`INJECTED_${scenario.name}`);
    }
  } });
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Recovery fixture', publicationTitle: 'Synthetic' });
  const sourceIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const sourceLayout = await repository.ingestBuffer(project.projectId, 'source.idml', sourceIdml, false);
  assert.ok(sourceLayout.idmlReport);
  const stories = sourceLayout.idmlReport.stories.filter((story) => story.isActive && story.editSafety === 'safe-editable');
  assert.equal(stories.length, 3);
  const stylesByName = new Map(sourceLayout.idmlReport.styles.filter((style) => style.kind === 'paragraph').map((style) => [style.name, style.styleId]));
  const styleForRole: Record<string, string> = {
    headline: stylesByName.get('Baslik_Ana')!, subtitle: stylesByName.get('Spot_Giris')!,
    pullQuote: stylesByName.get('Soru_Etiketi')!, body: stylesByName.get('Govde_Metin')!,
  };

  const imported: Array<Awaited<ReturnType<ProjectRepository['ingestBuffer']>>> = [];
  const sourceDocxBytes: Buffer[] = [];
  for (let index = 1; index <= 3; index++) {
    const bytes = await uniqueDocx(index);
    sourceDocxBytes.push(bytes);
    const article = await repository.ingestBuffer(project.projectId, `article-${index}.docx`, bytes, false);
    assert.ok(article.article);
    imported.push(article);
  }
  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: imported.map((item, index) => ({
      articleId: item.article!.articleId, position: index + 1, sectionLabel: `Article ${index + 1}`,
      archetypeCandidates: ['synthetic'], estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: sourceLayout.file.fileId, targetStoryId: stories[index]!.storyId,
      bindingStatus: 'confirmed' as const, locked: false, reviewRequired: false,
    })),
  };
  repository.saveIssuePlan(plan);
  const lossDigests = await Promise.all(imported.map(async (item, index) => {
    const compiled = await compileDocxFidelity(sourceDocxBytes[index]!, {
      articleId: item.article!.articleId, sourceFileId: item.file.fileId, fileName: 'composition-source.docx',
    });
    return computeDocxLossReportDigest(compiled.lossReport);
  }));
  const articles = imported.map((item, index) => ({
    articleId: item.article!.articleId, docxFileId: item.file.fileId, docxSha256: item.file.sha256,
    targetStoryId: stories[index]!.storyId,
    lossReportDigest: lossDigests[index]!,
    roleStyleMappings: [...new Set(item.article!.segments.map((segment) => segment.role))].map((role) => ({ role, paragraphStyleId: styleForRole[role]! })),
    blocks: item.article!.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId, orderIndex, role: segment.role, preservationStatus: segment.preservationStatus,
    })),
  }));
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: project.projectId,
    idmlSourceFileId: sourceLayout.file.fileId, idmlSourceSha256: sourceLayout.file.sha256,
    planId: plan.planId, planVersion: plan.version, mode: 'issue' as const, articles,
    idempotencyKey: `recovery-${scenario.name}-0001`,
  };
  const request = { ...unsignedRequest, proposalDigest: await digestIssueCompositionProposal(unsignedRequest) } as IssueCompositionRequest;

  let composeCalls = 0;
  const outputHashes: string[] = [];
  const expectedReplacements = async () => Promise.all(imported.map(async (item, index) => {
    const requested = request.articles[index]!;
    const resolved = await validateAndResolveCompiledArticle({
      article: item.article!, sourceDocxBytes: sourceDocxBytes[index]!, requested, capabilities: request.capabilities,
    });
    return {
      storyId: requested.targetStoryId,
      paragraphs: resolved.paragraphs,
    };
  }));

  const makeDependencies = async (
    activeRepository: ProjectRepository,
    jobs: NativeJobStore,
    artifactsStore: LocalArtifactStore,
  ): Promise<IssueCompositionServiceDependencies> => ({
    repository: {
      resolve: (value) => {
        const snapshot = activeRepository.getWorkspaceSnapshot(value.projectId);
        const sourceIdml = activeRepository.getFile(value.idmlSourceFileId);
        const sourceIdmlBytes = activeRepository.getFileBuffer(value.idmlSourceFileId);
        const resolvedArticles = value.articles.map((entry) => {
          const sourceDocx = activeRepository.getFile(entry.docxFileId);
          const sourceDocxBytes = activeRepository.getFileBuffer(entry.docxFileId);
          const article = activeRepository.getArticle(entry.articleId);
          return sourceDocx && sourceDocxBytes && article ? { sourceDocx, sourceDocxBytes, article } : undefined;
        });
        const currentPlan = activeRepository.getIssuePlan(value.planId);
        if (!snapshot || !sourceIdml || !sourceIdmlBytes || !currentPlan || resolvedArticles.some((entry) => !entry)) return undefined;
        return { project: snapshot.project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles as NonNullable<typeof resolvedArticles[number]>[], plan: currentPlan };
      },
      findCompositionByRequestDigest: (projectId, digest) => activeRepository.findCompositionByRequestDigest(projectId, digest),
      findCompositionByJobId: (jobId) => activeRepository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => activeRepository.saveIssueComposition(record),
    },
    artifacts: artifactsStore,
    jobs,
    compose: async ({ sourceIdmlBytes, articles: resolved, compiledArticles }) => {
      composeCalls++;
      const compiled = compiledArticles ?? await Promise.all(resolved.map(({ article, sourceDocxBytes: docxBytes }, index) =>
        validateAndResolveCompiledArticle({
          article, sourceDocxBytes: docxBytes, requested: request.articles[index]!, capabilities: request.capabilities,
        }),
      ));
      const replacements = compiled.map((item) => ({
        storyId: item.targetStoryId,
        paragraphs: item.paragraphs,
      }));
      const composed = await composeIdmlStories({ source: sourceIdmlBytes, replacements });
      outputHashes.push(composed.outputSha256);
      const structuralValidationReport = await validateIssueCompositionOutput(sourceIdmlBytes, composed.buffer, replacements);
      return {
        bytes: composed.buffer, warnings: composed.warnings, overset: composed.overset,
        nativeLayoutVerified: composed.nativeLayoutVerified, classification: 'structurally-composed', structuralValidationReport,
      };
    },
    fault: async (point) => {
      if (!failureInjected && 'serviceFault' in scenario && point === scenario.serviceFault) {
        failureInjected = true;
        throw new Error(`INJECTED_${scenario.name}`);
      }
      if (!failureInjected && 'armAt' in scenario && point === scenario.armAt) repositoryFaultArmed = true;
    },
  });

  const firstJobs = new NativeJobStore(jobRoot, {
    fault: (point) => {
      if (!failureInjected && 'jobFault' in scenario && point === scenario.jobFault) {
        failureInjected = true;
        throw new Error(`INJECTED_${scenario.name}`);
      }
    },
  });
  await firstJobs.load();
  let artifactFaultArmed = false;
  const firstArtifacts = new LocalArtifactStore(artifactRoot, {
    jobStateLookup: async (jobId) => (await firstJobs.get(jobId))?.state ?? null,
    fault: (point) => {
      if (!failureInjected && artifactFaultArmed && 'artifactFault' in scenario && point === scenario.artifactFault) {
        failureInjected = true;
        throw new Error(`INJECTED_${scenario.name}`);
      }
    },
  });
  await firstArtifacts.load();
  await firstArtifacts.putSource({ projectId: project.projectId, bytes: sourceIdml });
  artifactFaultArmed = true;
  const firstService = new IssueCompositionService(await makeDependencies(repository, firstJobs, firstArtifacts));
  await assert.rejects(firstService.compose(request), new RegExp(`INJECTED_${scenario.name}`));
  assert.equal(failureInjected, true, 'the configured durable boundary was reached');
  assert.equal(composeCalls, 'composeCallsBeforeFailure' in scenario ? scenario.composeCallsBeforeFailure : 1);
  assert.equal(outputHashes.length, composeCalls);
  const interruptedArtifacts = await firstArtifacts.list();
  const interruptedDerivatives = interruptedArtifacts.filter((artifact) => artifact.kind === 'derivative');
  assert.equal(interruptedDerivatives.length, 'expectedDerivativeCount' in scenario ? scenario.expectedDerivativeCount : 'retryFailsClosed' in scenario ? 0 : 1);
  assert.equal(interruptedArtifacts.filter((artifact) => artifact.kind === 'report').length, scenario.expectedQcCount);
  const interruptedJob = await firstJobs.findIdempotent(project.projectId, request.idempotencyKey);
  assert.ok(interruptedJob);
  const expectedJobState = 'expectedJobBeforeRestart' in scenario ? scenario.expectedJobBeforeRestart :
    scenario.name.includes('succeeded-after-append') || scenario.name === 'service-after-job-succeeded' || scenario.name.includes('completed-record')
      ? 'succeeded' : 'reconciliation-required';
  assert.equal(interruptedJob.state, expectedJobState);
  const interruptedRecord = repository.findCompositionByJobId(interruptedJob.jobId);
  const expectedRecordStatus = 'expectedRecordBeforeRestart' in scenario ? scenario.expectedRecordBeforeRestart : 'reconciliation-required';
  assert.equal(interruptedRecord?.lifecycleStatus ?? null, expectedRecordStatus);
  assert.equal(interruptedRecord?.derivativeArtifactId, interruptedDerivatives[0]?.artifactId);
  assert.equal(Boolean(interruptedRecord?.qcArtifactId), scenario.expectedQcCount === 1);
  if (interruptedDerivatives[0]) {
    const publishedDerivativeBytes = await firstArtifacts.read(interruptedDerivatives[0].artifactId);
    assert.equal(hash(publishedDerivativeBytes), outputHashes[0]);
  }

  // A later process starts from persisted repositories/journals, not in-memory doubles.
  if (scenario.expectedQcCount === 0) await new Promise((resolve) => setTimeout(resolve, 2_100));
  await releaseLeasedTestProjectRepository(repository);
  const reopenedRepository = await createLeasedTestProjectRepository(root);
  await reopenedRepository.ensureInitialized();
  const reopenedJobs = new NativeJobStore(jobRoot);
  await reopenedJobs.load();
  await reopenedJobs.recover();
  const reopenedArtifacts = new LocalArtifactStore(artifactRoot, { jobStateLookup: async (jobId) => (await reopenedJobs.get(jobId))?.state ?? null });
  await reopenedArtifacts.load();
  const reopenedService = new IssueCompositionService(await makeDependencies(reopenedRepository, reopenedJobs, reopenedArtifacts));
  if ('completedAfterRestart' in scenario && scenario.completedAfterRestart) {
    assert.equal(reopenedRepository.findCompositionByJobId(interruptedJob.jobId)?.lifecycleStatus, 'completed',
      'the completion manifest was committed before the directory-sync error and loads as completed after restart');
  }
  if ('retryFailsClosed' in scenario && scenario.retryFailsClosed) {
    await assert.rejects(reopenedService.compose(request), /COMPOSITION_RECONCILIATION_REQUIRED_NO_VISIBLE_ARTIFACTS/);
    const audit = await reopenedArtifacts.audit();
    assert.equal(audit.orphanFileIds.length, 1, 'the atomically published but unmanifested file remains visible to store audit');
    assert.deepEqual(audit.missingArtifactIds, []);
    assert.deepEqual(audit.corruptArtifactIds, []);
    assert.equal((await reopenedArtifacts.list()).filter((artifact) => artifact.kind === 'derivative' || artifact.kind === 'report').length, 0,
      'retry does not publish a second visible artifact when the first outcome has no manifest record');
    assert.equal((await reopenedJobs.findIdempotent(project.projectId, request.idempotencyKey))?.state, 'reconciliation-required');
    assert.equal(reopenedRepository.findCompositionByJobId(interruptedJob.jobId)?.lifecycleStatus, 'reconciliation-required');
    assert.deepEqual(reopenedRepository.getFileBuffer(sourceLayout.file.fileId), sourceIdml);
    for (let index = 0; index < imported.length; index++) {
      assert.deepEqual(reopenedRepository.getFileBuffer(imported[index]!.file.fileId), sourceDocxBytes[index]);
    }
    return;
  }
  const recovered = await reopenedService.compose(request);

  assert.equal(recovered.lifecycleStatus, 'completed');
  const expectedComposeCalls = 'composeCallsAfterRestart' in scenario ? scenario.composeCallsAfterRestart : scenario.expectedQcCount === 0 ? 2 : 1;
  assert.equal(composeCalls, expectedComposeCalls, scenario.expectedQcCount === 0
    ? 'recovery recomposes only when QC was not published' : 'recovery trusts and verifies already published derivative and QC');
  assert.equal(outputHashes.length, expectedComposeCalls);
  if (expectedComposeCalls === 2) assert.equal(outputHashes[1], outputHashes[0], 'same source and approved request regenerate the exact ZIP hash after a delay');
  if (interruptedDerivatives[0]) assert.equal(recovered.derivativeArtifactId, interruptedDerivatives[0].artifactId);
  const finalArtifacts = await reopenedArtifacts.list();
  assert.equal(finalArtifacts.filter((artifact) => artifact.kind === 'derivative' && artifact.jobId === recovered.jobId).length, 1);
  assert.equal(finalArtifacts.filter((artifact) => artifact.kind === 'report' && artifact.jobId === recovered.jobId).length, 1);
  assert.equal(hash(await reopenedArtifacts.read(recovered.derivativeArtifactId!)), outputHashes[0]);

  const qcBytes = await reopenedArtifacts.read(recovered.qcArtifactId!);
  const qc = JSON.parse(qcBytes.toString('utf8')) as { classification: string; derivativeSha256: string; structuralValidationReport: { status: string; outputSha256: string; verifiedStories: string[] } };
  assert.equal(qc.classification, 'structurally-composed');
  assert.equal(qc.derivativeSha256, outputHashes[0]);
  assert.equal(qc.structuralValidationReport.status, 'passed');
  assert.equal(qc.structuralValidationReport.outputSha256, outputHashes[0]);
  assert.deepEqual(qc.structuralValidationReport.verifiedStories, request.articles.map((article) => article.targetStoryId));
  assert.deepEqual(await validateIssueCompositionOutput(sourceIdml, await reopenedArtifacts.read(recovered.derivativeArtifactId!), await expectedReplacements()), qc.structuralValidationReport);
  await inspectIdmlBuffer(await reopenedArtifacts.read(recovered.derivativeArtifactId!), { fileId: 'recovered-derivative', fileName: 'recovered.idml' });

  const repeated = await reopenedService.compose(request);
  assert.equal(repeated.compositionId, recovered.compositionId);
  const conflicting = structuredClone(request);
  conflicting.articles[0]!.targetStoryId = 'conflicting-story';
  const { proposalDigest: _oldDigest, ...unsignedConflict } = conflicting;
  conflicting.proposalDigest = await digestIssueCompositionProposal(unsignedConflict);
  await assert.rejects(reopenedService.compose(conflicting), /idempotency/i);
  assert.equal((await reopenedArtifacts.list()).filter((artifact) => artifact.jobId === recovered.jobId && artifact.kind === 'derivative').length, 1,
    'same-key replay reuses one derivative; conflicting-key replay publishes nothing');

  assert.deepEqual(reopenedRepository.getFileBuffer(sourceLayout.file.fileId), sourceIdml, 'source IDML remains byte-identical');
  for (let index = 0; index < imported.length; index++) {
    assert.deepEqual(reopenedRepository.getFileBuffer(imported[index]!.file.fileId), sourceDocxBytes[index], `source DOCX ${index + 1} remains byte-identical`);
  }
});
