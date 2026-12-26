import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  digestIssueCompositionProposal,
  type IssueCompositionRequest,
  type NativeArtifactMetadata,
  type NativeJobRecord,
} from '../packages/contracts/src/index.ts';
import { IdempotencyConflictError, NativeJobStore } from '../src/server/native-job-store.ts';
import { IssueCompositionService, type IssueCompositionServiceDependencies } from '../src/server/issue-composition-service.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  OVERFLOW_SAFE_V1_PROFILE_REF,
  assertOverflowStoryTextAccounting,
  composeOverflowSafeV1,
  CompositionRefusalError,
} from '../src/server/overflow-composition-profile.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { compileDocxFidelity, parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import JSZip from 'jszip';

const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

async function makeMinimalDocx(text: string, options: { bold?: boolean } = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  const rPr = options.bold ? '<w:rPr><w:b/></w:rPr>' : '';
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r>${rPr}<w:t>${text}</w:t></w:r></w:p>
  </w:body>
</w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const PLAIN_DOCX_BUFFERS = await Promise.all([
  makeMinimalDocx('Paragraph 1'),
  makeMinimalDocx('Paragraph 2'),
]);
const BOLD_DOCX_BUFFER = await makeMinimalDocx('Paragraph 1', { bold: true });
const PLAIN_LOSS_DIGESTS = await Promise.all(
  PLAIN_DOCX_BUFFERS.map(async (buf, index) => {
    const compiled = await compileDocxFidelity(buf, { articleId: `article-${index + 1}`, sourceFileId: `docx-${index + 1}` });
    return computeDocxLossReportDigest(compiled.lossReport);
  }),
);
const BOLD_LOSS_DIGEST = computeDocxLossReportDigest(
  (await compileDocxFidelity(BOLD_DOCX_BUFFER, { articleId: 'article-1', sourceFileId: 'docx-1' })).lossReport,
);
const qcReport = (request: IssueCompositionRequest, source: Buffer, output: Buffer) => ({
  status: 'passed' as const, sourceSha256: hash(source), outputSha256: hash(output), sourceBytesPreserved: true as const,
  verifiedStories: request.articles.map((article) => article.targetStoryId), unchangedEntryCount: 1, nativeLayoutVerified: false as const,
});

async function proposal(idempotencyKey = 'compose-key-0001', options: { emphasized?: boolean } = {}): Promise<IssueCompositionRequest> {
  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'project-live',
    idmlSourceFileId: 'idml-1',
    idmlSourceSha256: hash(Buffer.from('source idml')),
    planId: 'plan-1',
    planVersion: 2,
    mode: 'issue' as const,
    articles: [0, 1].map((index) => {
      const docxBytes = index === 0 && options.emphasized ? BOLD_DOCX_BUFFER : PLAIN_DOCX_BUFFERS[index]!;
      const lossReportDigest = index === 0 && options.emphasized ? BOLD_LOSS_DIGEST : PLAIN_LOSS_DIGESTS[index]!;
      return {
        articleId: `article-${index + 1}`,
        docxFileId: `docx-${index + 1}`,
        docxSha256: hash(docxBytes),
        targetStoryId: `story-${index + 1}`,
        lossReportDigest,
        roleStyleMappings: [{ role: 'body' as const, paragraphStyleId: `body-${index + 1}` }],
        blocks: [{ sourceBlockId: `block-${index + 1}`, orderIndex: 0, role: 'body' as const, preservationStatus: 'preserved' as const }],
      };
    }),
    idempotencyKey,
  };
  return { ...proposal, proposalDigest: await digestIssueCompositionProposal(proposal) } as IssueCompositionRequest;
}

function fixture(options: { failAt?: string; emphasized?: boolean } = {}) {
  const idmlBytes = Buffer.from('source idml');
  const articleContexts = [0, 1].map((index) => {
    const docxBytes = index === 0 && options.emphasized ? BOLD_DOCX_BUFFER : PLAIN_DOCX_BUFFERS[index]!;
    const sha256 = hash(docxBytes);
    const article = {
      articleId: `article-${index + 1}`, sourceFileId: `docx-${index + 1}`, sourceSha256: sha256,
      isSampleData: false,
      segments: [{ sourceBlockId: `block-${index + 1}`, role: 'body', text: `Paragraph ${index + 1}`,
        preservationStatus: 'preserved', unsupportedFormattingFlags: [],
        revisions: [], referencedFootnoteIds: [], tableMetadata: null,
        inlineFormatting: { isPartialRunFormatting: false, hasBold: Boolean(index === 0 && options.emphasized), hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false },
        paragraphFormatting: { hasParagraphDefaultBold: false, hasParagraphDefaultItalic: false } }],
    };
    const file = { fileId: `docx-${index + 1}`, projectId: 'project-live', kind: 'docx', status: 'parsed', sha256, sizeBytes: docxBytes.length, isSampleData: false };
    return { article, file, bytes: docxBytes };
  });
  const context = {
    project: { projectId: 'project-live', name: 'Live', publicationTitle: 'Synthetic', createdAt: new Date().toISOString(), isSampleData: false },
    sourceIdml: { fileId: 'idml-1', projectId: 'project-live', kind: 'idml', status: 'parsed', sha256: hash(idmlBytes), sizeBytes: idmlBytes.length, isSampleData: false },
    sourceIdmlBytes: idmlBytes,
    plan: { projectId: 'project-live', planId: 'plan-1', version: 2, isSampleData: false,
      articles: articleContexts.map((item, index) => ({ articleId: item.article.articleId, targetIssueFileId: 'idml-1', targetStoryId: `story-${index + 1}`, bindingStatus: 'confirmed' })) },
    articles: articleContexts.map(({ article, file, bytes }) => ({ article, sourceDocx: file, sourceDocxBytes: bytes })),
  } as any;

  const jobs = new Map<string, NativeJobRecord>();
  const idempotency = new Map<string, string>();
  let jobVersion = 0;
  const records = new Map<string, any>();
  const artifactBytes = new Map<string, Buffer>();
  const artifacts: NativeArtifactMetadata[] = [];
  let artifactSerial = 0;
  const fail = (point: string) => {
    if (options.failAt === point) { options.failAt = undefined; throw new Error(`FAULT:${point}`); }
  };
  const makeArtifact = (kind: 'source' | 'derivative' | 'report', input: { projectId: string; bytes: Buffer; sourceArtifactId?: string; jobId?: string; validationStatus?: 'unverified' | 'structural' }) => {
    const artifactId = `art_${crypto.randomUUID()}`;
    const value = { schemaVersion: 1 as const, artifactId, kind, sha256: hash(input.bytes), sizeBytes: input.bytes.length,
      createdAt: new Date().toISOString(), projectId: input.projectId, sourceArtifactId: input.sourceArtifactId,
      jobId: input.jobId, validationStatus: input.validationStatus ?? 'unverified', cleanupEligible: false } as NativeArtifactMetadata;
    artifacts.push(value);
    artifactBytes.set(artifactId, Buffer.from(input.bytes));
    return value;
  };
  let composeCount = 0;
  const deps: IssueCompositionServiceDependencies = {
    repository: {
      resolve: () => context,
      findCompositionByRequestDigest: (_projectId, digest) => [...records.values()].find((record) => record.requestDigest === digest),
      findCompositionByJobId: (jobId) => [...records.values()].find((record) => record.jobId === jobId),
      saveIssueComposition: (record) => {
        records.set(record.compositionId, structuredClone(record));
        fail(record.lifecycleStatus === 'completed' ? 'completed-record' : record.lifecycleStatus === 'artifacts-published' ? 'pending-record' : 'running-record');
      },
    },
    artifacts: {
      list: async () => artifacts.map((item) => ({ ...item })),
      read: async (artifactId) => Buffer.from(artifactBytes.get(artifactId)! ),
      putSource: async (input) => {
        const result = makeArtifact('source', input);
        fail('source');
        return result;
      },
      putDerivative: async (input) => {
        const result = makeArtifact('derivative', input);
        fail('derivative');
        return result;
      },
      putReport: async (input) => {
        const result = makeArtifact('report', { ...input, validationStatus: 'structural' });
        fail('qc');
        return result;
      },
    },
    jobs: {
      findIdempotent: async (projectId, key) => {
        const jobId = idempotency.get(`${projectId}/${key}`);
        return jobId ? structuredClone(jobs.get(jobId)!) : null;
      },
      get: async (jobId) => jobs.has(jobId) ? structuredClone(jobs.get(jobId)!) : null,
      create: async (input) => {
        const key = `${input.projectId}/${input.idempotencyKey}`;
        const priorId = idempotency.get(key);
        if (priorId) {
          const prior = jobs.get(priorId)!;
          if (prior.requestDigest !== input.requestDigest) throw new IdempotencyConflictError();
          return structuredClone(prior);
        }
        fail('job-create-before');
        const now = new Date().toISOString();
        const job = { ...input, schemaVersion: 1, jobId: `job-${++jobVersion}`, state: 'queued', jobVersion: 1, createdAt: now, updatedAt: now } as NativeJobRecord;
        jobs.set(job.jobId, job); idempotency.set(key, job.jobId);
        fail('job-create-after');
        return structuredClone(job);
      },
      transition: async (jobId, state, details = {}) => {
        const current = jobs.get(jobId)!;
        fail(`job-${state}-before`);
        const next = { ...current, ...details, state, jobVersion: current.jobVersion + 1, updatedAt: new Date().toISOString() } as NativeJobRecord;
        jobs.set(jobId, next);
        fail(`job-${state}-after`);
        return structuredClone(next);
      },
    },
    compose: ({ articles, request, sourceIdmlBytes }) => {
      composeCount += 1;
      assert.equal(articles.length, 2);
      const bytes = Buffer.from('one synthetic batch IDML');
      return { bytes, warnings: [], overset: 'not-measured', nativeLayoutVerified: false, classification: 'structurally-composed', structuralValidationReport: qcReport(request, sourceIdmlBytes, bytes) };
    },
    fault: async (point) => fail(point),
    now: () => new Date('2026-01-02T00:00:00.000Z'),
  };
  return { deps, context, jobs, records, artifacts, artifactBytes, getComposeCount: () => composeCount };
}

test('stores pending record before job success, then returns only a verified completed record', async () => {
  const proposalRequest = await proposal();
  const f = fixture();
  const result = await new IssueCompositionService(f.deps).compose(proposalRequest);
  assert.equal(result.lifecycleStatus, 'completed');
  assert.equal(result.articles.length, 2);
  assert.equal(result.nativeLayoutVerified, false);
  assert.equal(f.artifacts.filter((a) => a.kind === 'derivative').length, 1);
  assert.equal(f.artifacts.filter((a) => a.kind === 'report').length, 1);
  assert.equal([...f.jobs.values()][0].state, 'succeeded');
  assert.equal(f.records.size, 1);
});

test('server refuses emphasized source content without an explicit character style before creating a job', async () => {
  const f = fixture({ emphasized: true });
  await assert.rejects(new IssueCompositionService(f.deps).compose(await proposal('compose-key-0001', { emphasized: true })), /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/);
  assert.equal(f.getComposeCount(), 0);
  assert.equal(f.jobs.size, 0);
  assert.equal(f.artifacts.filter((artifact) => artifact.kind === 'derivative').length, 0);
});

test('server rejects missing or mismatched proposal digests and stale plan versions before publication', async () => {
  const f = fixture();
  const valid = await proposal('digest-preflight-0001');
  const { proposalDigest: _digest, ...unsigned } = valid;
  await assert.rejects(new IssueCompositionService(f.deps).compose(unsigned as IssueCompositionRequest), /COMPOSITION_PROPOSAL_DIGEST_MISMATCH/);
  await assert.rejects(new IssueCompositionService(f.deps).compose({ ...valid, proposalDigest: '0'.repeat(64) }), /COMPOSITION_PROPOSAL_DIGEST_MISMATCH/);
  const stale = await proposal('stale-plan-preflight-0001');
  stale.planVersion += 1;
  const { proposalDigest: _staleDigest, ...staleUnsigned } = stale;
  stale.proposalDigest = await digestIssueCompositionProposal(staleUnsigned);
  await assert.rejects(new IssueCompositionService(f.deps).compose(stale), /COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH/);
  assert.equal(f.jobs.size, 0);
  assert.equal(f.artifacts.filter((artifact) => artifact.kind === 'derivative').length, 0);
});

test('same key and same digest reopen completed record without composing or publishing twice', async () => {
  const req = await proposal();
  const f = fixture();
  const first = await new IssueCompositionService(f.deps).compose(req);
  const reopenedService = new IssueCompositionService(f.deps);
  const second = await reopenedService.compose(req);
  assert.equal(first.compositionId, second.compositionId);
  assert.equal(f.getComposeCount(), 1);
  assert.equal(f.artifacts.filter((a) => a.kind === 'derivative').length, 1);
});

test('same key with changed proposal digest is rejected by the job journal', async () => {
  const first = await proposal();
  const changed = await proposal();
  changed.articles[0]!.targetStoryId = 'story-changed';
  const { proposalDigest: _old, ...withoutDigest } = changed;
  changed.proposalDigest = await digestIssueCompositionProposal(withoutDigest);
  const f = fixture();
  await new IssueCompositionService(f.deps).compose(first);
  await assert.rejects(new IssueCompositionService(f.deps).compose(changed), IdempotencyConflictError);
});

for (const faultAt of [
  'source', 'job-create-before', 'job-create-after', 'job-running-before', 'job-running-after',
  'derivative', 'qc', 'before-pending-record', 'pending-record', 'before-job-succeeded',
  'job-succeeded-before', 'job-succeeded-after', 'before-completed-record', 'completed-record',
]) {
  test(`recovers idempotently after injected ${faultAt} failure`, async () => {
    const req = await proposal();
    const f = fixture({ failAt: faultAt });
    const service = new IssueCompositionService(f.deps);
    await assert.rejects(service.compose(req), new RegExp(`FAULT:${faultAt}`));
    const result = await new IssueCompositionService(f.deps).compose(req);
    assert.equal(result.lifecycleStatus, 'completed');
    assert.equal(f.artifacts.filter((a) => a.kind === 'derivative').length, 1);
    assert.equal(f.artifacts.filter((a) => a.kind === 'report').length, 1);
    assert.equal(f.jobs.size, 1);
  });
}

test('native job journal exposes after-append failures as discoverable idempotent state', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composition-job-boundary-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  let failPoint: string | undefined = 'job-create-after-append';
  const store = new NativeJobStore(root, { fault: (point) => {
    if (point === failPoint) { failPoint = undefined; throw new Error(`fault:${point}`); }
  } });
  await store.load();
  const input = {
    projectId: 'project-live', idempotencyKey: 'journal-compose-key', requestDigest: hash(Buffer.from('journal-request')),
    mode: 'compose-idml' as const, documentId: 'idml-1', sourceArtifactId: 'art_source',
    sourceSha256: hash(Buffer.from('source idml')), issuePlanId: 'plan-1', issuePlanVersion: 2,
  };
  await assert.rejects(store.create(input), /job-create-after-append/);
  const created = await store.findIdempotent(input.projectId, input.idempotencyKey);
  assert.equal(created?.state, 'queued');
  failPoint = 'job-transition-running-after-append';
  await assert.rejects(store.transition(created!.jobId, 'running'), /job-transition-running-after-append/);
  const transitioned = await store.findIdempotent(input.projectId, input.idempotencyKey);
  assert.equal(transitioned?.state, 'running');
  const reopened = new NativeJobStore(root);
  await reopened.load();
  assert.equal((await reopened.findIdempotent(input.projectId, input.idempotencyKey))?.state, 'running');
});

test('restart resumes succeeded job from durable pending record and artifacts without republishing', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composition-restart-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic composition', publicationTitle: 'Synthetic Journal' });
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', idmlBytes, false);
  const docx = await repository.ingestBuffer(project.projectId, 'article.docx', docxBytes, false);
  const article = docx.article!;
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan({
    ...plan,
    version: 2,
    articles: [{ articleId: article.articleId, position: 1, sectionLabel: 'Test', archetypeCandidates: ['synthetic'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' }, targetIssueFileId: idml.file.fileId,
      targetStoryId: 'u320', bindingStatus: 'confirmed', locked: false, reviewRequired: false }],
  });
  const compiledDocx = await compileDocxFidelity(docxBytes, { articleId: article.articleId, sourceFileId: docx.file.fileId });
  const baseRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId, idmlSourceSha256: idml.file.sha256,
    planId: plan.planId, planVersion: 2, mode: 'single' as const,
    articles: [{ articleId: article.articleId, docxFileId: docx.file.fileId, docxSha256: docx.file.sha256,
      targetStoryId: 'u320', lossReportDigest: computeDocxLossReportDigest(compiledDocx.lossReport),
      roleStyleMappings: [...new Set(article.segments.map((segment) => segment.role))].map((role) => ({ role, paragraphStyleId: `style-${role}` })),
      blocks: article.segments.map((segment, orderIndex) => ({ sourceBlockId: segment.sourceBlockId, orderIndex, role: segment.role, preservationStatus: segment.preservationStatus })) }],
    idempotencyKey: 'restart-idempotency-key',
  };
  const request = { ...baseRequest, proposalDigest: await digestIssueCompositionProposal(baseRequest) } as IssueCompositionRequest;
  let failAfterSuccess = true;
  let composeCalls = 0;
  const makeDependencies = async (repo: ProjectRepository, jobs: NativeJobStore, artifacts: LocalArtifactStore): Promise<IssueCompositionServiceDependencies> => ({
    repository: {
      resolve: (value) => {
        const snapshot = repo.getWorkspaceSnapshot(value.projectId);
        const sourceIdml = repo.getFile(value.idmlSourceFileId);
        const sourceIdmlBytes = repo.getFileBuffer(value.idmlSourceFileId);
        const articles = value.articles.map((item) => {
          const sourceDocx = repo.getFile(item.docxFileId);
          const sourceDocxBytes = repo.getFileBuffer(item.docxFileId);
          const sourceArticle = repo.getArticle(item.articleId);
          return sourceDocx && sourceDocxBytes && sourceArticle ? { article: sourceArticle, sourceDocx, sourceDocxBytes } : undefined;
        });
        const currentPlan = repo.getIssuePlan(value.planId);
        if (!snapshot || !sourceIdml || !sourceIdmlBytes || !currentPlan || articles.some((item) => !item)) return undefined;
        return { project: snapshot.project, sourceIdml, sourceIdmlBytes, articles: articles as NonNullable<typeof articles[number]>[], plan: currentPlan };
      },
      findCompositionByRequestDigest: (projectId, digest) => repo.findCompositionByRequestDigest(projectId, digest),
      findCompositionByJobId: (jobId) => repo.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repo.saveIssueComposition(record),
    },
    artifacts,
    jobs,
    compose: ({ request, sourceIdmlBytes }) => {
      composeCalls += 1;
      const bytes = Buffer.from('one composed derivative');
      return { bytes, warnings: [], overset: 'not-measured', nativeLayoutVerified: false, classification: 'structurally-composed', structuralValidationReport: qcReport(request, sourceIdmlBytes, bytes) };
    },
  });

  const firstJobs = new NativeJobStore(path.join(root, 'jobs'), { fault: (point) => {
    if (point === 'job-transition-succeeded-after-append' && failAfterSuccess) { failAfterSuccess = false; throw new Error('ambiguous succeeded transition'); }
  } });
  await firstJobs.load();
  const firstArtifacts = new LocalArtifactStore(path.join(root, 'artifacts'), { jobStateLookup: async (jobId) => (await firstJobs.get(jobId))?.state ?? null });
  await firstArtifacts.load();
  const firstService = new IssueCompositionService(await makeDependencies(repository, firstJobs, firstArtifacts));
  await assert.rejects(firstService.compose(request), /ambiguous succeeded transition/);
  assert.equal(composeCalls, 1);
  const publishedCount = (await firstArtifacts.list()).length;

  await releaseLeasedTestProjectRepository(repository);
  const reopenedRepository = await createLeasedTestProjectRepository(root);
  await reopenedRepository.ensureInitialized();
  const reopenedJobs = new NativeJobStore(path.join(root, 'jobs'));
  await reopenedJobs.load();
  const reopenedArtifacts = new LocalArtifactStore(path.join(root, 'artifacts'), { jobStateLookup: async (jobId) => (await reopenedJobs.get(jobId))?.state ?? null });
  await reopenedArtifacts.load();
  await reopenedJobs.recover();
  const reopened = await new IssueCompositionService(await makeDependencies(reopenedRepository, reopenedJobs, reopenedArtifacts)).compose(request);
  assert.equal(reopened.lifecycleStatus, 'completed');
  assert.equal(composeCalls, 1, 'recovery uses the persisted output instead of recomposing');
  assert.equal((await reopenedArtifacts.list()).length, publishedCount, 'recovery does not republish either artifact');
  assert.equal((await reopenedJobs.findIdempotent(project.projectId, request.idempotencyKey))?.state, 'succeeded');
});

async function buildCenteredTemplateIdml(marginPt: number): Promise<Buffer> {
  const baseIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const zip = await JSZip.loadAsync(baseIdml);
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const halfFrameW = Number(((pageWidth - marginPt * 2) / 2).toFixed(4));
  const halfFrameH = Number(((pageHeight - marginPt * 2) / 2).toFixed(4));
  const spreadXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u101">
    <Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 ${pageHeight} ${pageWidth}" ItemTransform="1 0 0 1 -${pageWidth} -${Number((pageHeight / 2).toFixed(4))}"/>
    <TextFrame Self="tf_article_1" Name="tf_article_1" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="u_layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" ItemTransform="1 0 0 1 -${Number((pageWidth / 2).toFixed(4))} 0">
      <Properties>
        <PathGeometry>
          <GeometryPathType PathOpen="false">
            <PathPointArray>
              <PathPointType Anchor="-${halfFrameW} -${halfFrameH}" LeftDirection="-${halfFrameW} -${halfFrameH}" RightDirection="-${halfFrameW} -${halfFrameH}"/>
              <PathPointType Anchor="-${halfFrameW} ${halfFrameH}" LeftDirection="-${halfFrameW} ${halfFrameH}" RightDirection="-${halfFrameW} ${halfFrameH}"/>
              <PathPointType Anchor="${halfFrameW} ${halfFrameH}" LeftDirection="${halfFrameW} ${halfFrameH}" RightDirection="${halfFrameW} ${halfFrameH}"/>
              <PathPointType Anchor="${halfFrameW} -${halfFrameH}" LeftDirection="${halfFrameW} -${halfFrameH}" RightDirection="${halfFrameW} -${halfFrameH}"/>
            </PathPointArray>
          </GeometryPathType>
        </PathGeometry>
      </Properties>
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`;
  zip.file('Spreads/Spread_u101.xml', spreadXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildDocxWithForcedLineBreaks(): Promise<Buffer> {
  const baseDocx = await buildSyntheticDocxBuffer('turkish-multipage-article');
  const zip = await JSZip.loadAsync(baseDocx);
  const docXml = await zip.file('word/document.xml')!.async('string');
  const breakParagraph =
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr>' +
    '<w:r><w:t>Birinci dize İstanbul</w:t><w:br/><w:t>İkinci dize şair</w:t><w:cr/><w:t>Üçüncü dize ölçüm</w:t></w:r>' +
    '</w:p>';
  const updatedXml = docXml.replace('</w:body>', `${breakParagraph}</w:body>`);
  assert.notEqual(updatedXml, docXml);
  zip.file('word/document.xml', updatedXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildOverflowRequestForBuffers(idmlBytes: Buffer, docxBytes: Buffer) {
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'article-overflow-test',
    sourceFileId: 'docx-overflow-test',
    fileName: 'overflow-test.docx',
  });
  const compiledDocx = await compileDocxFidelity(docxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'overflow-test.docx',
  });
  const styleForRole = (role: string) =>
    role === 'headline' || role === 'heading'
      ? 'ParagraphStyle/Baslik_Ana'
      : ['subtitle', 'byline', 'lead', 'pullQuote'].includes(role)
        ? 'ParagraphStyle/Spot_Giris'
        : 'ParagraphStyle/Govde_Metin';
  const roles = [...new Set(article.segments.map((s) => s.role))];
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'project-overflow-unit',
    idmlSourceFileId: 'idml-overflow-test',
    idmlSourceSha256: hash(idmlBytes),
    planId: 'plan-overflow-test',
    planVersion: 2,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [{
      articleId: article.articleId,
      docxFileId: article.sourceFileId,
      docxSha256: article.sourceSha256,
      targetStoryId: 'u201',
      lossReportDigest: computeDocxLossReportDigest(compiledDocx.lossReport),
      roleStyleMappings: roles.map((role) => ({ role, paragraphStyleId: styleForRole(role) })),
      blocks: article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'overflow-unit-key',
  };
  const request = {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  } as IssueCompositionRequest;
  return { request, article };
}

for (const marginPt of [36, 48] as const) {
  test(`composeOverflowSafeV1 handles centered ${marginPt}pt-margin template and forced w:br/w:cr line breaks without geometry corruption`, async () => {
    const idmlBytes = await buildCenteredTemplateIdml(marginPt);
    const docxBytes = await buildDocxWithForcedLineBreaks();
    const { request, article } = await buildOverflowRequestForBuffers(idmlBytes, docxBytes);

    const result = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes: idmlBytes,
      article,
      sourceDocxBytes: docxBytes,
    });

    assert.ok(result.totalPagesUsed >= 2, `expected continuation pages for ${marginPt}pt template`);
    assert.equal(result.totalFramesUsed, result.totalPagesUsed);

    const outZip = await JSZip.loadAsync(result.buffer);
    const outSpreadXml = await outZip.file('Spreads/Spread_u101.xml')!.async('string');
    const existingFrameXml = outSpreadXml.match(/<TextFrame Self="tf_article_1"[\s\S]*?<\/TextFrame>/)?.[0];
    assert.ok(existingFrameXml);
    assert.match(existingFrameXml, /ItemTransform="1 0 0 1 -297\.64 0"/);
    assert.doesNotMatch(existingFrameXml, /GeometricBounds=/);

    const outReport = await inspectIdmlBuffer(result.buffer, {
      fileId: `out-${marginPt}`,
      fileName: `out-${marginPt}.idml`,
    });
    const flow = analyzeStoryFlows(outReport).find((entry) => entry.storyId === 'u201');
    assert.ok(flow && flow.status === 'verified-structural-chain');
    assert.equal(flow.orderedFrameIds.length, result.totalFramesUsed);
    assert.equal(flow.pageIds.length, result.totalPagesUsed);

    const contFrame = outReport.textFrames.find((frame) => frame.frameId === 'cont-frame-1')!;
    assert.equal(contFrame.geometry?.pageAssignment?.status, 'resolved');
    assert.deepEqual(contFrame.worldBounds, {
      top: marginPt,
      left: marginPt,
      bottom: Number((841.89 - marginPt).toFixed(4)),
      right: Number((595.28 - marginPt).toFixed(4)),
    });

    const outStory = outReport.stories.find((story) => story.storyId === 'u201')!;
    const outStoryXml = await outZip.file(outStory.filePath)!.async('string');
    const paragraphs = extractStoryParagraphsFromXml(outStoryXml);
    const lastParagraph = paragraphs[paragraphs.length - 1]!;
    assert.equal(lastParagraph.text, 'Birinci dize İstanbul\u2028İkinci dize şair\u2028Üçüncü dize ölçüm');
  });
}

test('composeOverflowSafeV1 fails closed when initialFrame worldBounds are missing or ambiguous', async () => {
  const baseIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const zip = await JSZip.loadAsync(baseIdml);
  const spreadPath = 'Spreads/Spread_u101.xml';
  const spreadXml = await zip.file(spreadPath)!.async('string');
  const brokenSpreadXml = spreadXml.replace(
    'ItemTransform="1 0 0 1 0 0">',
    'ItemTransform="not-a-valid-transform">'
  );
  assert.notEqual(brokenSpreadXml, spreadXml);
  zip.file(spreadPath, brokenSpreadXml);
  const brokenIdml = await zip.generateAsync({ type: 'nodebuffer' });
  const docxBytes = await buildSyntheticDocxBuffer('turkish-multipage-article');
  const { request, article } = await buildOverflowRequestForBuffers(brokenIdml, docxBytes);

  await assert.rejects(
    () => composeOverflowSafeV1({
      request,
      sourceIdmlBytes: brokenIdml,
      article,
      sourceDocxBytes: docxBytes,
    }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      (error.refusalCode === 'OVERFLOW_INITIAL_FRAME_GEOMETRY_UNAVAILABLE' ||
       error.refusalCode === 'OVERFLOW_REQUIRES_ONE_ACTIVE_SOURCE_FRAME')
  );
});

test('assertOverflowStoryTextAccounting accepts U+2028 break normalization and fails closed on true text or style drift', () => {
  const blocks = [
    { role: 'headline', text: 'Başlık\nAlt Satır' },
    { role: 'body', text: 'Satır 1\r\nSatır 2\rSatır 3' },
  ];
  const expectedStyleForRole = (role: string) =>
    role === 'headline' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin';

  const ok = assertOverflowStoryTextAccounting({
    blocks,
    paragraphs: [
      { text: 'Başlık\u2028Alt Satır', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'Satır 1\u2028Satır 2\u2028Satır 3', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    expectedStyleForRole,
  });
  assert.equal(ok.paragraphCount, 2);
  assert.equal(ok.characterCount, 'Başlık\u2028Alt SatırSatır 1\u2028Satır 2\u2028Satır 3'.length);

  assert.throws(
    () => assertOverflowStoryTextAccounting({
      blocks,
      paragraphs: [
        { text: 'Başlık\u2028Alt Satı', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        { text: 'Satır 1\u2028Satır 2\u2028Satır 3', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
      expectedStyleForRole,
    }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED'
  );

  assert.throws(
    () => assertOverflowStoryTextAccounting({
      blocks,
      paragraphs: [
        { text: 'Başlık\u2028Alt Satır', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
        { text: 'Satır 1\u2028Satır 2\u2028Satır 3', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
      expectedStyleForRole,
    }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED'
  );
});

test('IssueCompositionService validates and composes two same-role source styles with independent paragraph and conditional character styles', async () => {
  const f = fixture();
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:i/></w:rPr><w:t>Vurgulu giriş paragrafı</w:t></w:r></w:p>
    <w:p><w:r><w:t>Düz gövde paragrafı</w:t></w:r></w:p>
  </w:body>
</w:document>`);
  const scopedDocxBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const scopedDocxSha = hash(scopedDocxBytes);
  const scopedLossDigest = computeDocxLossReportDigest(
    (await compileDocxFidelity(scopedDocxBytes, { articleId: 'article-1', sourceFileId: 'docx-1' })).lossReport,
  );
  f.context.articles[0].sourceDocxBytes = scopedDocxBytes;
  f.context.articles[0].sourceDocx.sha256 = scopedDocxSha;
  f.context.articles[0].sourceDocx.sizeBytes = scopedDocxBytes.byteLength;
  f.context.articles[0].article.sourceSha256 = scopedDocxSha;
  const baseSegment = f.context.articles[0].article.segments[0];
  f.context.articles[0].article.segments = [
    {
      ...baseSegment,
      sourceBlockId: 'block-1',
      orderIndex: 0,
      role: 'body',
      styleName: 'BodyIntro',
      text: 'Vurgulu giriş paragrafı',
      inlineFormatting: {
        ...baseSegment.inlineFormatting,
        hasItalic: true,
      },
    },
    {
      ...baseSegment,
      sourceBlockId: 'block-2',
      orderIndex: 1,
      role: 'body',
      styleName: 'BodyStandard',
      text: 'Düz gövde paragrafı',
      inlineFormatting: {
        ...baseSegment.inlineFormatting,
        hasItalic: false,
      },
    },
  ];
  // Use a single-article context for mode: 'single'
  f.context.articles = [f.context.articles[0]];
  f.context.plan.articles = [f.context.plan.articles[0]];
  f.deps.compose = ({ articles, request, sourceIdmlBytes }) => {
    assert.equal(articles.length, 1);
    const bytes = Buffer.from('one synthetic scoped IDML');
    return {
      bytes,
      warnings: [],
      overset: 'not-measured',
      nativeLayoutVerified: false,
      classification: 'structurally-composed',
      structuralValidationReport: qcReport(request, sourceIdmlBytes, bytes),
    };
  };

  const makeScopedRequest = async (
    roleStyleMappings: IssueCompositionRequest['articles'][number]['roleStyleMappings'],
    idempotencyKey: string
  ): Promise<IssueCompositionRequest> => {
    const base = {
      schemaVersion: SCHEMA_VERSION,
      projectId: f.context.project.projectId,
      idmlSourceFileId: f.context.sourceIdml.fileId,
      idmlSourceSha256: f.context.sourceIdml.sha256,
      planId: f.context.plan.planId,
      planVersion: f.context.plan.version,
      mode: 'single' as const,
      articles: [
        {
          articleId: f.context.articles[0].article.articleId,
          docxFileId: f.context.articles[0].sourceDocx.fileId,
          docxSha256: f.context.articles[0].sourceDocx.sha256,
          targetStoryId: 'story-1',
          lossReportDigest: scopedLossDigest,
          roleStyleMappings,
          blocks: f.context.articles[0].article.segments.map(
            (seg: { sourceBlockId: string; role: 'body'; preservationStatus: 'preserved' }, idx: number) => ({
              sourceBlockId: seg.sourceBlockId,
              orderIndex: idx,
              role: seg.role,
              preservationStatus: seg.preservationStatus,
            })
          ),
        },
      ],
      idempotencyKey,
    };
    return { ...base, proposalDigest: await digestIssueCompositionProposal(base) } as IssueCompositionRequest;
  };

  // 1. Distinct sourceStyleName mappings with characterStyleId ONLY on italic BodyIntro => succeeds!
  const validReq = await makeScopedRequest(
    [
      {
        role: 'body',
        sourceStyleName: 'BodyIntro',
        paragraphStyleId: 'ParagraphStyle/BodyIntro',
        characterStyleId: 'CharacterStyle/Italic',
      },
      {
        role: 'body',
        sourceStyleName: 'BodyStandard',
        paragraphStyleId: 'ParagraphStyle/Body',
      },
    ],
    'scoped-valid-key'
  );
  const completed = await new IssueCompositionService(f.deps).compose(validReq);
  assert.equal(completed.lifecycleStatus, 'completed');

  // 2. Missing characterStyleId on italic BodyIntro => rejected with COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED
  const missingCharReq = await makeScopedRequest(
    [
      { role: 'body', sourceStyleName: 'BodyIntro', paragraphStyleId: 'ParagraphStyle/BodyIntro' },
      { role: 'body', sourceStyleName: 'BodyStandard', paragraphStyleId: 'ParagraphStyle/Body' },
    ],
    'scoped-missing-char-key'
  );
  await assert.rejects(
    new IssueCompositionService(f.deps).compose(missingCharReq),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/
  );

  // 3. Unscoped role default cannot silently cover BodyStandard when BodyIntro is scoped => COMPOSITION_STYLE_MAPPING_MISSING
  const partialScopedReq = await makeScopedRequest(
    [
      {
        role: 'body',
        sourceStyleName: 'BodyIntro',
        paragraphStyleId: 'ParagraphStyle/BodyIntro',
        characterStyleId: 'CharacterStyle/Italic',
      },
      { role: 'body', paragraphStyleId: 'ParagraphStyle/Body' },
    ],
    'scoped-partial-default-key'
  );
  await assert.rejects(
    new IssueCompositionService(f.deps).compose(partialScopedReq),
    /COMPOSITION_STYLE_MAPPING_MISSING/
  );
});
