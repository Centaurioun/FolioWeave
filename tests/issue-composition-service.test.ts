import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SCHEMA_VERSION, type IssueCompositionRecord, type IssueCompositionRequest, type NativeArtifactMetadata } from '../packages/contracts/src/index.ts';
import { IssueCompositionService, type IssueCompositionServiceDependencies, type ResolvedIssueComposition } from '../src/server/issue-composition-service.ts';

const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const sourceIdmlBytes = Buffer.from('synthetic source IDML');
  const sourceDocxBytes = Buffer.from('synthetic source DOCX');
  const project = { projectId: 'project-real', name: 'Synthetic test', publicationTitle: 'Test', createdAt: '2026-01-01T00:00:00.000Z', isSampleData: false };
  const sourceIdml = { fileId: 'idml-file', projectId: project.projectId, kind: 'idml', status: 'parsed', sha256: sha(sourceIdmlBytes), sizeBytes: sourceIdmlBytes.length, isSampleData: false };
  const sourceDocx = { fileId: 'docx-file', projectId: project.projectId, kind: 'docx', status: 'parsed', sha256: sha(sourceDocxBytes), sizeBytes: sourceDocxBytes.length, isSampleData: false };
  const article = { articleId: 'article-1', sourceFileId: sourceDocx.fileId, sourceSha256: sourceDocx.sha256, isSampleData: false, segments: [{ sourceBlockId: 'block-1', text: 'Synthetic story block', role: 'body', preservationStatus: 'preserved', unsupportedFormattingFlags: [], inlineFormatting: { isPartialRunFormatting: false, hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false }, paragraphFormatting: { hasParagraphDefaultBold: false, hasParagraphDefaultItalic: false } }] };
  const plan = { planId: 'plan-1', projectId: project.projectId, version: 2, isSampleData: false, articles: [{ articleId: article.articleId, targetIssueFileId: sourceIdml.fileId, targetStoryId: 'story-active', bindingStatus: 'confirmed' }] };
  const context = { project, sourceIdml, sourceIdmlBytes, sourceDocx, sourceDocxBytes, article, plan } as unknown as ResolvedIssueComposition;
  const request: IssueCompositionRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: project.projectId, issuePlanId: plan.planId, issuePlanVersion: plan.version,
    sourceIdmlFileId: sourceIdml.fileId, sourceIdmlSha256: sourceIdml.sha256,
    articleId: article.articleId, sourceDocxFileId: sourceDocx.fileId, sourceDocxSha256: sourceDocx.sha256,
    targetStoryId: 'story-active', styleMappings: [{ editorialRole: 'body', paragraphStyleId: 'style-body' }],
    blockAccounting: [{ articleId: article.articleId, sourceFileId: sourceDocx.fileId, sourceSha256: sourceDocx.sha256, sourceBlockId: 'block-1', disposition: 'placed', targetStoryId: 'story-active' }],
    confirmed: true, idempotencyKey: 'synthetic-idem-key-001',
  };
  const records = new Map<string, IssueCompositionRecord>();
  const artifacts: NativeArtifactMetadata[] = [];
  let nextArtifact = 1;
  const artifact = (input: { projectId: string; bytes: Buffer; kind: 'source' | 'derivative' | 'report'; sourceArtifactId?: string; jobId?: string; validationStatus?: 'unverified' | 'structural' }): NativeArtifactMetadata => {
    const item = { schemaVersion: 1, artifactId: `art_${String(nextArtifact++).padStart(8, '0')}-1111-4111-8111-111111111111`, kind: input.kind, sha256: sha(input.bytes), sizeBytes: input.bytes.length, createdAt: '2026-01-01T00:00:00.000Z', projectId: input.projectId, sourceArtifactId: input.sourceArtifactId, jobId: input.jobId, validationStatus: input.validationStatus ?? 'structural', cleanupEligible: false } as NativeArtifactMetadata;
    artifacts.push(item);
    return item;
  };
  let composeCount = 0;
  const deps: IssueCompositionServiceDependencies = {
    repository: {
      resolve: () => context,
      findCompositionByRequestDigest: (_projectId, digest) => [...records.values()].find((r) => r.requestDigest === digest),
      saveIssueComposition: (record) => records.set(record.compositionId, record),
    },
    artifacts: {
      list: async () => artifacts,
      putSource: async ({ projectId, bytes }) => artifact({ projectId, bytes, kind: 'source' }),
      putDerivative: async ({ projectId, bytes, sourceArtifactId, jobId, validationStatus }) => artifact({ projectId, bytes, kind: 'derivative', sourceArtifactId, jobId, validationStatus }),
      putReport: async ({ projectId, bytes, sourceArtifactId, jobId }) => artifact({ projectId, bytes, kind: 'report', sourceArtifactId, jobId, validationStatus: 'structural' }),
    },
    compose: ({ sourceIdmlBytes: idml, sourceDocxBytes: docx }) => {
      composeCount += 1;
      assert.deepEqual(idml, sourceIdmlBytes);
      assert.deepEqual(docx, sourceDocxBytes);
      return { bytes: Buffer.from('synthetic composed IDML'), warnings: [], overset: 'not-measured', nativeLayoutVerified: false };
    },
    now: () => new Date('2026-01-02T00:00:00.000Z'),
  };
  return { request, context, deps, records, artifacts, getComposeCount: () => composeCount };
}

test('stores a structural derivative and QC record with source provenance', async () => {
  const f = fixture();
  const result = await new IssueCompositionService(f.deps).compose(f.request);
  assert.equal(result.classification, 'structurally-composed');
  assert.equal(result.nativeLayoutVerified, false);
  assert.equal(result.overset, 'not-measured');
  assert.equal(result.sourceIdmlSha256, f.request.sourceIdmlSha256);
  assert.equal(result.sourceDocxSha256, f.request.sourceDocxSha256);
  assert.equal(f.artifacts.filter((a) => a.kind === 'derivative').length, 1, 'the editable IDML derivative is stored');
  assert.equal(f.artifacts.filter((a) => a.kind === 'report').length, 1, 'QC is stored as a separate report artifact');
  assert.equal(f.records.size, 1);
});

test('deduplicates a repeated composition request from persisted records', async () => {
  const f = fixture();
  const service = new IssueCompositionService(f.deps);
  const first = await service.compose(f.request);
  const second = await service.compose(f.request);
  assert.equal(first.compositionId, second.compositionId);
  assert.equal(f.getComposeCount(), 1);
});

test('rejects inferred plan bindings and changed source bytes before composing', async () => {
  const f = fixture();
  (f.context.plan.articles[0] as { bindingStatus: string }).bindingStatus = 'inferred';
  await assert.rejects(new IssueCompositionService(f.deps).compose(f.request), /COMPOSITION_BINDING_OR_CONFIRMATION_INVALID/);

  const changed = fixture();
  (changed.context as unknown as { sourceIdmlBytes: Buffer }).sourceIdmlBytes = Buffer.from('tampered');
  await assert.rejects(new IssueCompositionService(changed.deps).compose(changed.request), /COMPOSITION_SOURCE_BYTES_FINGERPRINT_MISMATCH/);
});
