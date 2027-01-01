import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { buildIssueProductionOutput, normalizeManifestProofKind } from '../src/server/production-output.ts';
import { SCHEMA_VERSION, UploadedFileRecord, VersionedIssuePlan } from '../packages/contracts/src/index.ts';

const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

test('issue output packages source bytes unchanged with ordered article ledgers and truthful provenance', async () => {
  const layoutBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const layoutFile: UploadedFileRecord = {
    fileId: 'layout-1', projectId: 'project-1', originalName: 'issue.idml', sanitizedName: 'issue.idml',
    kind: 'idml', mimeType: 'application/vnd.adobe InDesign', sizeBytes: layoutBytes.length, sha256: digest(layoutBytes),
    uploadedAt: '2026-01-01T00:00:00.000Z', status: 'parsed', proofKind: 'approximate-idml-preview', isSampleData: true,
  };
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'article-1', sourceFileId: 'docx-1', fileName: 'article.docx', isSampleData: true,
  });
  const report = await inspectIdmlBuffer(layoutBytes, { fileId: layoutFile.fileId, fileName: layoutFile.originalName, isSampleData: true });
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION, planId: 'plan-1', projectId: 'project-1', publicationId: 'pub-1',
    issueTitle: 'Issue One', issueNumber: '1', version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved', targetPageBudget: 32, createdBy: 'user-authored', nativeLayoutVerified: false, isSampleData: true,
    articles: [{ articleId: article.articleId, position: 1, sectionLabel: 'Features', archetypeCandidates: ['essay'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' }, targetIssueFileId: layoutFile.fileId,
      targetStoryId: 'u320', bindingStatus: 'confirmed', locked: true, reviewRequired: false }],
  };

  const output = await buildIssueProductionOutput({
    projectId: 'project-1', plan, layoutFile, layoutBytes, layoutReport: report, articles: [article],
    sourceDocxBytesByFileId: new Map([['docx-1', docxBytes]]),
  });
  const zip = await JSZip.loadAsync(output.bytes);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  assert.equal(manifest.proofKind, 'approximate-structural-idml');
  assert.equal(manifest.sourceLayout.proofKind, 'approximate-structural-idml');
  assert.deepEqual(await zip.file('sources/layout.idml')!.async('nodebuffer'), layoutBytes);
  const key = crypto.createHash('sha256').update('article-1').digest('hex').slice(0, 20);
  assert.deepEqual(await zip.file(`sources/article-${key}.docx`)!.async('nodebuffer'), docxBytes);
  const ledger = JSON.parse(await zip.file(`editorial/article-${key}.json`)!.async('string'));
  assert.deepEqual(ledger.segments.map((segment: { sourceBlockId: string }) => segment.sourceBlockId), article.segments.map(segment => segment.sourceBlockId));
  assert.deepEqual(ledger.segments.map((segment: { text: string }) => segment.text), article.segments.map(segment => segment.text));
  assert.equal(output.validationStatus, 'structural');
  assert.equal(output.sha256, digest(output.bytes));
  assert.equal(output.provenance.sourceLayoutSha256, layoutFile.sha256);
  assert.equal(output.provenance.previewMode, 'approximate-structural-idml');
  assert.equal(output.warnings.some(warning => /InDesign|native/i.test(warning)), true);
  assert.equal(output.fileName.endsWith('.zip'), true);

  const orphanPlan: VersionedIssuePlan = {
    ...plan,
    articles: [{ ...plan.articles[0]!, targetStoryId: 'uc29' }],
  };
  const orphanOutput = await buildIssueProductionOutput({
    projectId: 'project-1', plan: orphanPlan, layoutFile, layoutBytes, layoutReport: report, articles: [article],
  });
  const orphanZip = await JSZip.loadAsync(orphanOutput.bytes);
  const orphanManifest = JSON.parse(await orphanZip.file('manifest.json')!.async('string'));
  assert.equal(orphanManifest.placements[0].placementStatus, 'needs-review');
  assert.equal(orphanManifest.placements[0].storyActive, false);
  assert.equal(orphanOutput.warnings.some(warning => warning.includes('etkin')), true);
});

test('issue output refuses a layout whose imported bytes do not match the recorded source hash', async () => {
  const layoutBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const layoutFile: UploadedFileRecord = {
    fileId: 'layout-1', projectId: 'project-1', originalName: 'issue.idml', sanitizedName: 'issue.idml', kind: 'idml',
    mimeType: 'application/octet-stream', sizeBytes: layoutBytes.length, sha256: '0'.repeat(64), uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed', proofKind: 'approximate-idml-preview', isSampleData: false,
  };
  const report = await inspectIdmlBuffer(layoutBytes, { fileId: 'layout-1', fileName: 'issue.idml' });
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION, planId: 'plan-1', projectId: 'project-1', publicationId: 'pub-1',
    issueTitle: 'Issue One', issueNumber: '1', version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'proposed', targetPageBudget: 32, articles: [], createdBy: 'user-authored', nativeLayoutVerified: false, isSampleData: false,
  };
  await assert.rejects(() => buildIssueProductionOutput({
    projectId: 'project-1', plan, layoutFile, layoutBytes, layoutReport: report, articles: [],
  }), /hash|digest|fingerprint/i);
});

test('normalizeManifestProofKind translates approximate-idml-preview to approximate-structural-idml', () => {
  assert.equal(normalizeManifestProofKind('approximate-idml-preview'), 'approximate-structural-idml');
  assert.equal(normalizeManifestProofKind('approximate-structural-idml'), 'approximate-structural-idml');
  assert.equal(normalizeManifestProofKind('source-proof-pdf'), 'source-proof-pdf');
  assert.equal(normalizeManifestProofKind('none'), 'none');
});

test('issue output rejects IDML layout records carrying mismatched source-proof-pdf proofKind and normalizes none to approximate-structural-idml', async () => {
  const layoutBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const sha = digest(layoutBytes);
  const report = await inspectIdmlBuffer(layoutBytes, { fileId: 'layout-1', fileName: 'issue.idml', isSampleData: true });
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION, planId: 'plan-1', projectId: 'project-1', publicationId: 'pub-1',
    issueTitle: 'Issue One', issueNumber: '1', version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved', targetPageBudget: 32, articles: [], createdBy: 'user-authored', nativeLayoutVerified: false, isSampleData: true,
  };
  const baseLayoutFile: UploadedFileRecord = {
    fileId: 'layout-1', projectId: 'project-1', originalName: 'issue.idml', sanitizedName: 'issue.idml',
    kind: 'idml', mimeType: 'application/vnd.adobe.indesign-idml-package', sizeBytes: layoutBytes.length, sha256: sha,
    uploadedAt: '2026-01-01T00:00:00.000Z', status: 'parsed', proofKind: 'approximate-structural-idml', isSampleData: true,
  };

  await assert.rejects(
    () => buildIssueProductionOutput({
      projectId: 'project-1',
      plan,
      layoutFile: { ...baseLayoutFile, proofKind: 'source-proof-pdf' },
      layoutBytes,
      layoutReport: report,
      articles: [],
    }),
    /inconsistent with file kind/i,
  );

  const canonicalOutput = await buildIssueProductionOutput({
    projectId: 'project-1',
    plan,
    layoutFile: baseLayoutFile,
    layoutBytes,
    layoutReport: report,
    articles: [],
  });
  const canonicalManifest = JSON.parse(await (await JSZip.loadAsync(canonicalOutput.bytes)).file('manifest.json')!.async('string'));
  assert.equal(canonicalManifest.sourceLayout.proofKind, 'approximate-structural-idml');

  const noneOutput = await buildIssueProductionOutput({
    projectId: 'project-1',
    plan,
    layoutFile: { ...baseLayoutFile, proofKind: 'none' },
    layoutBytes,
    layoutReport: report,
    articles: [],
  });
  const noneManifest = JSON.parse(await (await JSZip.loadAsync(noneOutput.bytes)).file('manifest.json')!.async('string'));
  assert.equal(noneManifest.sourceLayout.proofKind, 'approximate-structural-idml');
});
