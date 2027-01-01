import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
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

test('normal compose() performs at most one artifacts.list() scan and reuses per-run metadata cache without sharing across runs', async () => {
  const req = await proposal('dedupe-single-list-0001');
  const f = fixture();
  let listCalls = 0;
  const originalList = f.deps.artifacts.list;
  f.deps.artifacts.list = async () => {
    listCalls += 1;
    return originalList();
  };

  const service = new IssueCompositionService(f.deps);
  const completed = await service.compose(req);
  assert.equal(completed.lifecycleStatus, 'completed');
  assert.equal(listCalls, 1, 'normal compose() must call artifacts.list() at most once');

  // A subsequent compose() call on the same service instance must load fresh store state (not reuse the previous run cache).
  listCalls = 0;
  const reopened = await service.compose(req);
  assert.equal(reopened.compositionId, completed.compositionId);
  assert.equal(listCalls, 1, 'subsequent compose() must start with a fresh per-run cache');

  // If the derivative metadata disappears from the store between runs, a subsequent compose() must fail closed.
  const derivativeIndex = f.artifacts.findIndex((item) => item.artifactId === completed.derivativeArtifactId);
  assert.ok(derivativeIndex >= 0);
  f.artifacts.splice(derivativeIndex, 1);
  await assert.rejects(service.compose(req), /COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH/);
});

test('verifyCompletedRecord() uses single artifacts.list() without get(), zero list() calls with get(), and always reads fresh state', async () => {
  const req = await proposal('verify-completed-lookup-0001');
  const f = fixture();
  let listCalls = 0;
  const originalList = f.deps.artifacts.list;
  f.deps.artifacts.list = async () => {
    listCalls += 1;
    return originalList();
  };

  const service = new IssueCompositionService(f.deps);
  const completed = await service.compose(req);
  assert.equal(listCalls, 1);

  // Without artifacts.get(), verifyCompletedRecord() must call artifacts.list() at most once.
  listCalls = 0;
  await service.verifyCompletedRecord(completed);
  assert.equal(listCalls, 1, 'verifyRecordArtifacts must consolidate metadata lookup into a single list() call when get() is absent');

  // With optional artifacts.get(), verifyCompletedRecord() must call list() zero times and get() twice.
  let getCalls = 0;
  f.deps.artifacts.get = async (artifactId) => {
    getCalls += 1;
    const found = f.artifacts.find((item) => item.artifactId === artifactId);
    return found ? { ...found } : null;
  };
  listCalls = 0;
  await service.verifyCompletedRecord(completed);
  assert.equal(listCalls, 0, 'verifyCompletedRecord() must call artifacts.list() zero times when get() is provided');
  assert.equal(getCalls, 2, 'verifyCompletedRecord() must look up derivative and qc artifacts via get()');

  // Tampering with stored derivative bytes must be caught immediately on reopen verification.
  f.artifactBytes.set(completed.derivativeArtifactId!, Buffer.from('tampered derivative bytes'));
  await assert.rejects(service.verifyCompletedRecord(completed), /COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE/);
});

test('verifyCompletedRecord() reads fresh metadata and bytes from disk via LocalArtifactStore and rejects tampered blobs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-verify-fresh-disk-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  t.after(async () => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Fresh reopen test', publicationTitle: 'Synthetic Journal' });
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', idmlBytes, false);
  const docx = await repository.ingestBuffer(project.projectId, 'article.docx', docxBytes, false);
  const article = docx.article!;
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan({
    ...plan,
    version: 2,
    articles: [{
      articleId: article.articleId, position: 1, sectionLabel: 'Test', archetypeCandidates: ['synthetic'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' }, targetIssueFileId: idml.file.fileId,
      targetStoryId: 'u320', bindingStatus: 'confirmed', locked: false, reviewRequired: false,
    }],
  });
  const compiledDocx = await compileDocxFidelity(docxBytes, { articleId: article.articleId, sourceFileId: docx.file.fileId });
  const baseRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId, idmlSourceSha256: idml.file.sha256,
    planId: plan.planId, planVersion: 2, mode: 'single' as const,
    articles: [{
      articleId: article.articleId, docxFileId: docx.file.fileId, docxSha256: docx.file.sha256,
      targetStoryId: 'u320', lossReportDigest: computeDocxLossReportDigest(compiledDocx.lossReport),
      roleStyleMappings: [...new Set(article.segments.map((segment) => segment.role))].map((role) => ({ role, paragraphStyleId: `style-${role}` })),
      blocks: article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId, orderIndex, role: segment.role, preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'fresh-disk-verify-key',
  };
  const request = { ...baseRequest, proposalDigest: await digestIssueCompositionProposal(baseRequest) } as IssueCompositionRequest;

  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  await jobs.load();
  const artifactRoot = path.join(root, 'artifacts');
  const artifacts = new LocalArtifactStore(artifactRoot, { jobStateLookup: async (jobId) => (await jobs.get(jobId))?.state ?? null });
  await artifacts.load();

  let listCalls = 0;
  let getCalls = 0;
  const wrappedArtifacts: IssueCompositionServiceDependencies['artifacts'] = {
    list: async () => { listCalls += 1; return artifacts.list(); },
    get: async (artifactId) => { getCalls += 1; return artifacts.get(artifactId); },
    read: (artifactId) => artifacts.read(artifactId),
    putSource: (input) => artifacts.putSource(input),
    putDerivative: (input) => artifacts.putDerivative(input),
    putReport: (input) => artifacts.putReport(input),
  };

  const service = new IssueCompositionService({
    repository: {
      resolve: (value) => {
        const snapshot = repository.getWorkspaceSnapshot(value.projectId);
        const sourceIdml = repository.getFile(value.idmlSourceFileId);
        const sourceIdmlBytes = repository.getFileBuffer(value.idmlSourceFileId);
        const resolvedArticles = value.articles.map((item) => {
          const sourceDocx = repository.getFile(item.docxFileId);
          const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
          const sourceArticle = repository.getArticle(item.articleId);
          return sourceDocx && sourceDocxBytes && sourceArticle ? { article: sourceArticle, sourceDocx, sourceDocxBytes } : undefined;
        });
        const currentPlan = repository.getIssuePlan(value.planId);
        if (!snapshot || !sourceIdml || !sourceIdmlBytes || !currentPlan || resolvedArticles.some((item) => !item)) return undefined;
        return { project: snapshot.project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles as NonNullable<typeof resolvedArticles[number]>[], plan: currentPlan };
      },
      findCompositionByRequestDigest: (projectId, digest) => repository.findCompositionByRequestDigest(projectId, digest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: wrappedArtifacts,
    jobs,
    compose: ({ request: req, sourceIdmlBytes }) => {
      const bytes = Buffer.from('composed derivative payload');
      return {
        bytes, warnings: [], overset: 'not-measured', nativeLayoutVerified: false,
        classification: 'structurally-composed', structuralValidationReport: qcReport(req, sourceIdmlBytes, bytes),
      };
    },
  });

  const completed = await service.compose(request);
  assert.equal(listCalls, 1, 'compose() with LocalArtifactStore performs a single list() scan');

  listCalls = 0;
  getCalls = 0;
  await service.verifyCompletedRecord(completed);
  assert.equal(listCalls, 0, 'verifyCompletedRecord() uses LocalArtifactStore.get() without calling list()');
  assert.equal(getCalls, 2);

  // Tamper the persisted derivative blob on disk and ensure verifyCompletedRecord() fails closed.
  const derivativePath = path.join(artifactRoot, 'objects', 'derivative', `${completed.derivativeArtifactId}.blob`);
  await writeFile(derivativePath, Buffer.from('corrupted derivative payload!'));
  await assert.rejects(service.verifyCompletedRecord(completed), /Artifact integrity check failed|COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE/);
});

test('markReconciliation skips artifacts.list() when derivative and qcArtifact are already known', async () => {
  const req = await proposal('mark-reconciliation-skip-list-0001');
  const f = fixture({ failAt: 'before-pending-record' });
  let listCalls = 0;
  const originalList = f.deps.artifacts.list;
  f.deps.artifacts.list = async () => {
    listCalls += 1;
    return originalList();
  };

  await assert.rejects(new IssueCompositionService(f.deps).compose(req), /FAULT:before-pending-record/);
  assert.equal(listCalls, 1, 'markReconciliation must not call artifacts.list() when derivative and qcArtifact are already passed');
});

test('commitPersistedArtifacts and recoverSucceededJob do not run duplicate verifyRecordArtifacts passes', async () => {
  // 1. commitPersistedArtifacts path (fault before-job-succeeded leaves saved record with both artifact IDs and job running/reconciliation-required)
  {
    const req = await proposal('no-dup-verify-commit-0001');
    const f = fixture({ failAt: 'before-job-succeeded' });
    await assert.rejects(new IssueCompositionService(f.deps).compose(req), /FAULT:before-job-succeeded/);

    const readIds: string[] = [];
    const originalRead = f.deps.artifacts.read;
    f.deps.artifacts.read = async (artifactId) => {
      readIds.push(artifactId);
      return originalRead(artifactId);
    };
    const completed = await new IssueCompositionService(f.deps).compose(req);
    assert.equal(completed.lifecycleStatus, 'completed');
    const derivativeReads = readIds.filter((id) => id === completed.derivativeArtifactId).length;
    const qcReads = readIds.filter((id) => id === completed.qcArtifactId).length;
    assert.equal(derivativeReads, 1, 'commitPersistedArtifacts recovery must verify derivative artifact only once');
    assert.equal(qcReads, 1, 'commitPersistedArtifacts recovery must verify QC artifact only once');
  }

  // 2. recoverSucceededJob path (fault before-completed-record leaves job succeeded and saved record with both artifact IDs)
  {
    const req = await proposal('no-dup-verify-recover-0001');
    const f = fixture({ failAt: 'before-completed-record' });
    await assert.rejects(new IssueCompositionService(f.deps).compose(req), /FAULT:before-completed-record/);

    const readIds: string[] = [];
    const originalRead = f.deps.artifacts.read;
    f.deps.artifacts.read = async (artifactId) => {
      readIds.push(artifactId);
      return originalRead(artifactId);
    };
    const completed = await new IssueCompositionService(f.deps).compose(req);
    assert.equal(completed.lifecycleStatus, 'completed');
    const derivativeReads = readIds.filter((id) => id === completed.derivativeArtifactId).length;
    const qcReads = readIds.filter((id) => id === completed.qcArtifactId).length;
    assert.equal(derivativeReads, 1, 'recoverSucceededJob must verify derivative artifact only once');
    assert.equal(qcReads, 1, 'recoverSucceededJob must verify QC artifact only once');
  }
});

test('IssueCompositionService passes immutable source and output buffers without defensive Buffer.from() copies', async () => {
  const req = await proposal('no-buffer-copies-0001');
  const f = fixture();
  const originalIdmlSnapshot = Buffer.from(f.context.sourceIdmlBytes);
  const originalDocxSnapshots = f.context.articles.map((item: { sourceDocxBytes: Buffer }) => Buffer.from(item.sourceDocxBytes));
  let composedOutputBuffer: Buffer | undefined;

  let composeReceivedIdml: Buffer | undefined;
  let composeReceivedDocx: Buffer[] = [];
  let putSourceBuffer: Buffer | undefined;
  let putDerivativeBuffer: Buffer | undefined;
  let putReportBuffer: Buffer | undefined;

  const originalCompose = f.deps.compose;
  f.deps.compose = async (input) => {
    composeReceivedIdml = input.sourceIdmlBytes;
    composeReceivedDocx = input.articles.map((item) => item.sourceDocxBytes);
    const output = await originalCompose(input);
    composedOutputBuffer = output.bytes;
    return output;
  };
  const originalPutSource = f.deps.artifacts.putSource;
  f.deps.artifacts.putSource = async (input) => {
    putSourceBuffer = input.bytes;
    return originalPutSource(input);
  };
  const originalPutDerivative = f.deps.artifacts.putDerivative;
  f.deps.artifacts.putDerivative = async (input) => {
    putDerivativeBuffer = input.bytes;
    return originalPutDerivative(input);
  };
  const originalPutReport = f.deps.artifacts.putReport;
  f.deps.artifacts.putReport = async (input) => {
    putReportBuffer = input.bytes;
    return originalPutReport(input);
  };

  const completed = await new IssueCompositionService(f.deps).compose(req);
  assert.equal(completed.lifecycleStatus, 'completed');

  // Verify reference identity (no defensive Buffer.from() copies)
  assert.strictEqual(composeReceivedIdml, f.context.sourceIdmlBytes, 'sourceIdmlBytes passed to compose() without copying');
  assert.strictEqual(putSourceBuffer, f.context.sourceIdmlBytes, 'sourceIdmlBytes passed to putSource() without copying');
  assert.strictEqual(composeReceivedDocx.length, f.context.articles.length);
  for (let i = 0; i < f.context.articles.length; i += 1) {
    assert.strictEqual(composeReceivedDocx[i], f.context.articles[i].sourceDocxBytes, `sourceDocxBytes[${i}] passed to compose() without copying`);
  }
  assert.strictEqual(putDerivativeBuffer, composedOutputBuffer, 'output.bytes passed to putDerivative() without copying');
  assert.ok(Buffer.isBuffer(putReportBuffer) && putReportBuffer.byteLength > 0);

  // Verify downstream callers did not mutate source buffers
  assert.deepEqual(f.context.sourceIdmlBytes, originalIdmlSnapshot);
  for (let i = 0; i < originalDocxSnapshots.length; i += 1) {
    assert.deepEqual(f.context.articles[i].sourceDocxBytes, originalDocxSnapshots[i]);
  }
});
