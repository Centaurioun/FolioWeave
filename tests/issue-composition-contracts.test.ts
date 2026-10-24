import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IssueCompositionRequestSchema,
  IssueCompositionRecordSchema,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';

const hash = 'a'.repeat(64);
const request = {
  schemaVersion: SCHEMA_VERSION,
  projectId: 'project-1',
  issuePlanId: 'plan-1',
  issuePlanVersion: 2,
  sourceIdmlFileId: 'file-idml',
  sourceIdmlSha256: hash,
  articleId: 'article-1',
  sourceDocxFileId: 'file-docx',
  sourceDocxSha256: hash,
  targetStoryId: 'story-1',
  styleMappings: [{ editorialRole: 'body', paragraphStyleId: 'ParagraphStyle/body' }],
  blockAccounting: [{
    articleId: 'article-1', sourceFileId: 'file-docx', sourceSha256: hash,
    sourceBlockId: 'block-1', disposition: 'placed', targetStoryId: 'story-1',
  }],
  confirmed: true,
  idempotencyKey: 'request-key-123',
};

test('composition request requires confirmation, exact hashes, and source block accounting', () => {
  assert.equal(IssueCompositionRequestSchema.safeParse(request).success, true);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...request, confirmed: false }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...request, sourceIdmlSha256: 'bad' }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...request, blockAccounting: [] }).success, false);
});

test('composition record cannot claim native layout verification or measured overset', () => {
  const record = {
    schemaVersion: SCHEMA_VERSION,
    compositionId: 'composition-1', jobId: 'job-1', projectId: 'project-1', issuePlanId: 'plan-1', issuePlanVersion: 2,
    sourceIdmlFileId: 'file-idml', sourceIdmlSha256: hash, articleId: 'article-1',
    sourceDocxFileId: 'file-docx', sourceDocxSha256: hash, targetStoryId: 'story-1',
    derivativeArtifactId: 'artifact-1', derivativeSha256: hash, qcArtifactId: 'artifact-qc',
    requestDigest: hash, classification: 'native-layout-unverified',
    blockAccounting: request.blockAccounting, warnings: [], overset: 'not-measured',
    nativeLayoutVerified: false, createdAt: new Date().toISOString(),
  };
  assert.equal(IssueCompositionRecordSchema.safeParse(record).success, true);
  assert.equal(IssueCompositionRecordSchema.safeParse({ ...record, nativeLayoutVerified: true }).success, false);
  assert.equal(IssueCompositionRecordSchema.safeParse({ ...record, overset: 'fits' }).success, false);
});
