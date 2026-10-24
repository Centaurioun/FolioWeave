import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import test from 'node:test';
import { digestIssueCompositionProposal, SCHEMA_VERSION, type IssueCompositionRequest } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { buildDocxFidelityLedger } from '../packages/docx-core/src/fidelity.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { IssueCompositionService, type IssueCompositionServiceDependencies } from '../src/server/issue-composition-service.ts';
import { ProjectRepository } from '../src/server/repository.ts';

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

test('real composer and stores recover derivative-before-QC publication without changing its hash', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-deterministic-recovery-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'projects');
  const artifactRoot = path.join(root, 'artifacts');
  const jobRoot = path.join(root, 'jobs');

  const repository = new ProjectRepository(projectRoot);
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
  const articles = imported.map((item, index) => ({
    articleId: item.article!.articleId, docxFileId: item.file.fileId, docxSha256: item.file.sha256,
    targetStoryId: stories[index]!.storyId,
    roleStyleMappings: [...new Set(item.article!.segments.map((segment) => segment.role))].map((role) => ({ role, paragraphStyleId: styleForRole[role]! })),
    blocks: item.article!.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId, orderIndex, role: segment.role, preservationStatus: segment.preservationStatus,
    })),
  }));
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: project.projectId,
    idmlSourceFileId: sourceLayout.file.fileId, idmlSourceSha256: sourceLayout.file.sha256,
    planId: plan.planId, planVersion: plan.version, mode: 'issue' as const, articles,
    idempotencyKey: 'derivative-before-qc-0001',
  };
  const request = { ...unsignedRequest, proposalDigest: await digestIssueCompositionProposal(unsignedRequest) } as IssueCompositionRequest;

  let failAfterDerivative = true;
  let composeCalls = 0;
  const outputHashes: string[] = [];
  const expectedReplacements = () => imported.map((item, index) => {
    const requested = request.articles[index]!;
    const ledger = buildDocxFidelityLedger(item.article!);
    return {
      storyId: requested.targetStoryId,
      paragraphs: ledger.entries.map((entry) => ({
        text: entry.text,
        paragraphStyleId: requested.roleStyleMappings.find((mapping) => mapping.role === entry.role)!.paragraphStyleId!,
        characterStyleId: requested.roleStyleMappings.find((mapping) => mapping.role === entry.role)?.characterStyleId,
      })),
    };
  });

  const makeDependencies = async (
    activeRepository: ProjectRepository,
    jobs: NativeJobStore,
    artifactsStore: LocalArtifactStore,
    injectFailure: boolean,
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
    compose: async ({ sourceIdmlBytes, articles: resolved }) => {
      composeCalls++;
      const replacements = resolved.map(({ article }, index) => {
        const requested = request.articles[index]!;
        const ledger = buildDocxFidelityLedger(article);
        return {
          storyId: requested.targetStoryId,
          paragraphs: ledger.entries.map((entry) => ({
            text: entry.text,
            paragraphStyleId: requested.roleStyleMappings.find((mapping) => mapping.role === entry.role)!.paragraphStyleId!,
            characterStyleId: requested.roleStyleMappings.find((mapping) => mapping.role === entry.role)?.characterStyleId,
          })),
        };
      });
      const composed = await composeIdmlStories({ source: sourceIdmlBytes, replacements });
      outputHashes.push(composed.outputSha256);
      const structuralValidationReport = await validateIssueCompositionOutput(sourceIdmlBytes, composed.buffer, replacements);
      return {
        bytes: composed.buffer, warnings: composed.warnings, overset: composed.overset,
        nativeLayoutVerified: composed.nativeLayoutVerified, classification: 'structurally-composed', structuralValidationReport,
      };
    },
    fault: async (point) => {
      if (injectFailure && point === 'after-derivative' && failAfterDerivative) {
        failAfterDerivative = false;
        throw new Error('INJECTED_AFTER_DERIVATIVE_BEFORE_QC');
      }
    },
  });

  const firstJobs = new NativeJobStore(jobRoot);
  await firstJobs.load();
  const firstArtifacts = new LocalArtifactStore(artifactRoot, { jobStateLookup: async (jobId) => (await firstJobs.get(jobId))?.state ?? null });
  await firstArtifacts.load();
  const firstService = new IssueCompositionService(await makeDependencies(repository, firstJobs, firstArtifacts, true));
  await assert.rejects(firstService.compose(request), /INJECTED_AFTER_DERIVATIVE_BEFORE_QC/);
  assert.equal(composeCalls, 1);
  assert.equal(outputHashes.length, 1);
  const interruptedArtifacts = await firstArtifacts.list();
  const interruptedDerivatives = interruptedArtifacts.filter((artifact) => artifact.kind === 'derivative');
  assert.equal(interruptedDerivatives.length, 1);
  assert.equal(interruptedArtifacts.filter((artifact) => artifact.kind === 'report').length, 0);
  const interruptedJob = await firstJobs.findIdempotent(project.projectId, request.idempotencyKey);
  assert.ok(interruptedJob);
  assert.equal(interruptedJob.state, 'reconciliation-required');
  const interruptedRecord = repository.findCompositionByJobId(interruptedJob.jobId);
  assert.equal(interruptedRecord?.lifecycleStatus, 'reconciliation-required');
  assert.equal(interruptedRecord?.derivativeArtifactId, interruptedDerivatives[0]!.artifactId);
  assert.equal(interruptedRecord?.qcArtifactId, undefined);
  const publishedDerivativeBytes = await firstArtifacts.read(interruptedDerivatives[0]!.artifactId);
  assert.equal(hash(publishedDerivativeBytes), outputHashes[0]);

  // A genuinely later writer process starts from persisted repositories/journals, not
  // in-memory test doubles. Recovery recomposes the same bytes before it can trust QC.
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const reopenedRepository = new ProjectRepository(projectRoot);
  await reopenedRepository.ensureInitialized();
  const reopenedJobs = new NativeJobStore(jobRoot);
  await reopenedJobs.load();
  await reopenedJobs.recover();
  const reopenedArtifacts = new LocalArtifactStore(artifactRoot, { jobStateLookup: async (jobId) => (await reopenedJobs.get(jobId))?.state ?? null });
  await reopenedArtifacts.load();
  const reopenedService = new IssueCompositionService(await makeDependencies(reopenedRepository, reopenedJobs, reopenedArtifacts, false));
  const recovered = await reopenedService.compose(request);

  assert.equal(recovered.lifecycleStatus, 'completed');
  assert.equal(composeCalls, 2, 'the recovered operation invokes the real composer again');
  assert.equal(outputHashes.length, 2);
  assert.equal(outputHashes[1], outputHashes[0], 'same source and approved request regenerate the exact ZIP hash after a delay');
  assert.equal(recovered.derivativeArtifactId, interruptedDerivatives[0]!.artifactId);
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
  assert.deepEqual(await validateIssueCompositionOutput(sourceIdml, publishedDerivativeBytes, expectedReplacements()), qc.structuralValidationReport);
  await inspectIdmlBuffer(await reopenedArtifacts.read(recovered.derivativeArtifactId!), { fileId: 'recovered-derivative', fileName: 'recovered.idml' });

  assert.deepEqual(reopenedRepository.getFileBuffer(sourceLayout.file.fileId), sourceIdml, 'source IDML remains byte-identical');
  for (let index = 0; index < imported.length; index++) {
    assert.deepEqual(reopenedRepository.getFileBuffer(imported[index]!.file.fileId), sourceDocxBytes[index], `source DOCX ${index + 1} remains byte-identical`);
  }
});
