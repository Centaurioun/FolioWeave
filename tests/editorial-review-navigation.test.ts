import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QualityControlView, resolveFindingWorkspaceSelection } from '../src/components/DesignDnaAndQualityViews.tsx';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';
import {
  buildSemanticTestEditOperation,
  buildWorkspaceTestEditOperation,
  LayoutWorkspaceView,
  resolveSupportedWorkspaceArticleId,
  resolveWorkspaceArticleBinding,
} from '../src/components/LayoutWorkspaceView.tsx';
import { DesignerContextSummary } from '../src/components/DesignerContextSummary.tsx';
import { StoryFlowReviewPanel } from '../src/components/StoryFlowReviewPanel.tsx';
import type { IdmlInspectionReport } from '../packages/contracts/src/index.ts';

const report = (findingTarget: string): IdmlInspectionReport => ({
  fileId: 'synthetic-idml', fileName: 'synthetic.idml', sha256: 'f'.repeat(64), documentFingerprint: 'fingerprint',
  inspectedAt: '2026-10-25T00:00:00Z', idmlVersion: null, status: 'parsed', previewMode: 'approximate-structural-idml',
  counts: { zipEntries: 1, totalUncompressedBytes: 1, spreads: 1, masterSpreads: 0, stories: 1, storiesActive: 1, storiesOrphan: 0, textFrames: 1, imageFrames: 0, styles: 0, links: 0, securityWarnings: 0 },
  spreads: [{ spreadId: 'spread-syn', filePath: 'Spreads/Spread.xml', spreadType: 'document-spread', pages: [], textFrameIds: ['frame-syn'], imageFrameIds: [] }],
  textFrames: [{ frameId: 'frame-syn', spreadId: 'spread-syn', spreadType: 'document-spread', isVisible: true, pageId: null, parentStoryId: 'story-syn', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: null, rawBounds: null, worldBounds: null, geometry: undefined }],
  imageFrames: [], stories: [{ storyId: 'story-syn', filePath: 'Stories/Story.xml', characterCount: 1, wordCount: 1, paragraphCount: 1, sampleExcerpt: '', appliedParagraphStyles: [], appliedCharacterStyles: [], referencedByFrameIds: ['frame-syn'], referencedOnSpreadIds: ['spread-syn'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', unsupportedConstructs: [] }],
  findings: [{ findingId: 'finding-syn', severity: 'warning', code: 'BROKEN_THREAD_LINK', message: 'Synthetic finding', targetId: findingTarget }],
} as unknown as IdmlInspectionReport);

const linkedPlan = { articles: [{ articleId: 'article-syn', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-syn' }] } as never;

test('designer article context survives navigation only while current file and Story remain plan/report linked', () => {
  const currentReport = report('frame-syn');
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', 'synthetic-idml', 'story-syn', linkedPlan, currentReport), 'article-syn');
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', 'other-idml', 'story-syn', linkedPlan, currentReport), undefined, 'file changes clear unrelated article context');
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', 'synthetic-idml', undefined, linkedPlan, currentReport), undefined, 'spread-only navigation does not retain an unproven Story association');
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', 'synthetic-idml', 'other-story', linkedPlan, currentReport), undefined, 'frame or Story changes clear a different article association');
  const orphan = { ...currentReport, stories: [{ ...currentReport.stories[0]!, isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only' }] } as IdmlInspectionReport;
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', 'synthetic-idml', 'story-syn', linkedPlan, orphan), undefined, 'unsafe Story cannot support editorial association');
});

test('direct workspace selection resolves unique bound article and fails closed on unbound, ambiguous, or unsafe stories', () => {
  const multiStoryReport = {
    ...report('frame-a'),
    stories: [
      { ...report('frame-a').stories[0]!, storyId: 'story-a', referencedByFrameIds: ['frame-a'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-b', referencedByFrameIds: ['frame-b'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-unbound', referencedByFrameIds: ['frame-u'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-ambiguous', referencedByFrameIds: ['frame-amb'] },
      { ...report('frame-a').stories[0]!, storyId: 'uc29', isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] },
      { ...report('frame-a').stories[0]!, storyId: 'story-hidden', isActive: false, storyContext: 'hidden-only', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] },
      { ...report('frame-a').stories[0]!, storyId: 'story-master', isActive: false, storyContext: 'master-spread-only', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] },
    ],
    textFrames: [
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-a', parentStoryId: 'story-a' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-b', parentStoryId: 'story-b' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-u', parentStoryId: 'story-unbound' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-amb', parentStoryId: 'story-ambiguous' },
    ],
  } as unknown as IdmlInspectionReport;

  const multiPlan = {
    articles: [
      { articleId: 'article-a', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-a' },
      { articleId: 'article-b', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-b' },
      { articleId: 'article-amb-1', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-ambiguous' },
      { articleId: 'article-amb-2', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-ambiguous' },
      { articleId: 'article-orphan', targetIssueFileId: 'synthetic-idml', targetStoryId: 'uc29' },
      { articleId: 'article-hidden', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-hidden' },
      { articleId: 'article-master', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-master' },
    ],
  } as never;

  // Direct selection without caller articleId resolves unique bound article
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-a', multiPlan, multiStoryReport), 'article-a');
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-b', multiPlan, multiStoryReport), 'article-b');

  // Cross-story switching resolves the clicked story's unique bound article
  assert.equal(resolveSupportedWorkspaceArticleId('article-a', 'synthetic-idml', 'story-b', multiPlan, multiStoryReport), 'article-b');

  // Unbound and ambiguous stories fail closed on direct or mismatched selection
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-unbound', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId('article-a', 'synthetic-idml', 'story-unbound', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-ambiguous', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId('article-a', 'synthetic-idml', 'story-ambiguous', multiPlan, multiStoryReport), undefined);

  // Explicit caller articleId matching an entry for (fileId, storyId) is preserved
  assert.equal(resolveSupportedWorkspaceArticleId('article-amb-1', 'synthetic-idml', 'story-ambiguous', multiPlan, multiStoryReport), 'article-amb-1');

  // File mismatch, empty fileId, undefined storyId, and unsafe stories fail closed
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, '', 'story-a', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'other-idml', 'story-a', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', undefined, multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'uc29', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-hidden', multiPlan, multiStoryReport), undefined);
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-master', multiPlan, multiStoryReport), undefined);
});

test('workspace semantic edit validation binds sourceArticleId to the target story instead of articles[0]', () => {
  const multiStoryReport = {
    ...report('frame-a'),
    stories: [
      { ...report('frame-a').stories[0]!, storyId: 'story-a', referencedByFrameIds: ['frame-a'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-b', referencedByFrameIds: ['frame-b'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-unbound', referencedByFrameIds: ['frame-u'] },
      { ...report('frame-a').stories[0]!, storyId: 'story-ambiguous', referencedByFrameIds: ['frame-amb'] },
      { ...report('frame-a').stories[0]!, storyId: 'uc29', isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] },
    ],
    textFrames: [
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-a', parentStoryId: 'story-a' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-b', parentStoryId: 'story-b' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-u', parentStoryId: 'story-unbound' },
      { ...report('frame-a').textFrames[0]!, frameId: 'frame-amb', parentStoryId: 'story-ambiguous' },
    ],
  } as unknown as IdmlInspectionReport;

  const multiPlan = {
    articles: [
      { articleId: 'article-a', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-a' },
      { articleId: 'article-b', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-b' },
      { articleId: 'article-amb-1', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-ambiguous' },
      { articleId: 'article-amb-2', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-ambiguous' },
      { articleId: 'article-orphan', targetIssueFileId: 'synthetic-idml', targetStoryId: 'uc29' },
    ],
  } as never;

  const opBDirect = buildWorkspaceTestEditOperation({
    report: multiStoryReport,
    targetStoryId: 'story-b',
    selectedFrameId: 'frame-b',
    bindingConfirmed: true,
    workspaceArticleId: undefined,
    plan: multiPlan,
  });
  assert.equal(opBDirect.sourceArticleId, 'article-b');
  assert.deepEqual(opBDirect.preserve, ['frame:frame-b.parentStoryId']);

  const opBSwitch = buildWorkspaceTestEditOperation({
    report: multiStoryReport,
    targetStoryId: 'story-b',
    selectedFrameId: 'frame-b',
    bindingConfirmed: false,
    workspaceArticleId: 'article-a',
    plan: multiPlan,
  });
  assert.equal(opBSwitch.sourceArticleId, 'article-b');
  assert.equal(opBSwitch.bindingState, 'inferred');

  const opUnbound = buildWorkspaceTestEditOperation({
    report: multiStoryReport,
    targetStoryId: 'story-unbound',
    selectedFrameId: 'frame-u',
    bindingConfirmed: true,
    workspaceArticleId: 'article-a',
    plan: multiPlan,
  });
  assert.equal(opUnbound.sourceArticleId, undefined);
  assert.equal(opUnbound.bindingState, 'inferred');

  const opAmbiguous = buildWorkspaceTestEditOperation({
    report: multiStoryReport,
    targetStoryId: 'story-ambiguous',
    selectedFrameId: 'frame-amb',
    bindingConfirmed: true,
    workspaceArticleId: undefined,
    plan: multiPlan,
  });
  assert.equal(opAmbiguous.sourceArticleId, undefined);
  assert.equal(opAmbiguous.bindingState, 'inferred');

  const opOrphan = buildWorkspaceTestEditOperation({
    report: multiStoryReport,
    targetStoryId: 'uc29',
    selectedFrameId: 'frame-a',
    bindingConfirmed: true,
    workspaceArticleId: 'article-a',
    plan: multiPlan,
  });
  assert.equal(opOrphan.sourceArticleId, undefined);
  assert.equal(opOrphan.bindingState, 'inferred');
  assert.equal(opOrphan.target.frameId, undefined);
  assert.deepEqual(opOrphan.preserve, []);
});

test('semantic preflight only uses confirmation from the matching planned article', () => {
  const currentReport = report('frame-syn');
  const target = { articleId: 'article-syn', targetIssueFileId: currentReport.fileId, targetStoryId: 'story-syn' };
  const operation = (bindingStatus: 'inferred' | 'confirmed', bindingConfirmed: boolean) => buildWorkspaceTestEditOperation({
    report: currentReport, targetStoryId: target.targetStoryId, selectedFrameId: 'frame-syn', bindingConfirmed,
    plan: { articles: [{ ...target, targetStoryId: 'other', bindingStatus: 'confirmed' }, { ...target, bindingStatus }] } as never,
  });
  assert.equal(operation('inferred', true).bindingState, 'inferred');
  assert.equal(operation('confirmed', false).bindingState, 'inferred');
  assert.equal(operation('confirmed', true).bindingState, 'confirmed');
  const staleFrame = buildWorkspaceTestEditOperation({
    report: currentReport, targetStoryId: target.targetStoryId, selectedFrameId: 'deleted-frame', bindingConfirmed: true,
    plan: { articles: [{ ...target, bindingStatus: 'confirmed' }] } as never,
  });
  assert.equal(staleFrame.sourceArticleId, undefined);
  assert.equal(staleFrame.bindingState, 'inferred');
});

test('a stale active flag cannot substitute for a visible document frame', () => {
  const stale = report('frame-syn');
  stale.textFrames[0]!.isVisible = false;
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', stale.fileId, 'story-syn', linkedPlan, stale), undefined);
  stale.textFrames[0]!.isVisible = true;
  stale.spreads = [];
  assert.equal(resolveSupportedWorkspaceArticleId('article-syn', stale.fileId, 'story-syn', linkedPlan, stale), undefined);
});

test('an unbound story is never pre-checked as confirmed', () => {
  const html = renderToStaticMarkup(React.createElement(LayoutWorkspaceView, {
    projectId: 'project-syn', files: [{ fileId: 'synthetic-idml', originalName: 'synthetic.idml', kind: 'idml', isSampleData: true }],
    idmlReports: { 'synthetic-idml': report('frame-syn') }, articles: [], onValidateOperation: async () => ({ valid: false }),
    onRequestAISuggestion: async () => {}, aiAvailable: false, isBusy: false,
  } as never));
  const checkbox = html.match(/<input type="checkbox"[^>]*>[^<]*<span>Bağlantı durumu onaylandı/)?.[0];
  assert.ok(checkbox);
  assert.match(checkbox, /disabled=""/);
  assert.doesNotMatch(checkbox, /checked=""/);
});

test('quality findings expose a route only when the target resolves to an existing object', () => {
  const props = { idmlReports: { 'synthetic-idml': report('frame-syn') }, articles: [], plan: null, onOpenFinding: () => {} };
  const supported = renderToStaticMarkup(React.createElement(QualityControlView, props));
  assert.match(supported, /Bulgunun nesnesini mizanpaj alanında aç/);
  const unsupported = renderToStaticMarkup(React.createElement(QualityControlView, { ...props, idmlReports: { 'synthetic-idml': report('missing-target') } }));
  assert.doesNotMatch(unsupported, /Bulgunun nesnesini mizanpaj alanında aç/);
  assert.match(unsupported, /Synthetic finding/);
});

test('designer context keeps unsafe Story visible as read-only and never labels it editable', () => {
  const html = renderToStaticMarkup(React.createElement(DesignerContextSummary, {
    fileName: 'very-long-synthetic-source.idml', spreadId: 'spread-syn', frameId: 'frame-syn',
    storyId: 'orphan-story', storyContext: 'orphan', articleId: 'article-syn', articleTitle: 'Sentetik makale',
  }));
  assert.match(html, /orphan-story/);
  assert.match(html, /Salt okunur/);
  assert.match(html, /Sentetik makale/);
  assert.doesNotMatch(html, /düzenlenebilir hedef/);
});

test('finding selection keeps an orphan frame inspectable without promoting its Story', () => {
  const unsafe = report('frame-syn');
  unsafe.stories[0] = { ...unsafe.stories[0], isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] };
  const selection = resolveFindingWorkspaceSelection(unsafe, 'frame-syn');
  assert.deepEqual(selection, { fileId: 'synthetic-idml', spreadId: 'spread-syn', frameId: 'frame-syn' });
});

test('finding frame without a reported spread does not expose a broken route', () => {
  const malformed = report('frame-syn');
  malformed.spreads = [];
  assert.equal(resolveFindingWorkspaceSelection(malformed, 'frame-syn'), null);
  const html = renderToStaticMarkup(React.createElement(QualityControlView, {
    idmlReports: { 'synthetic-idml': malformed }, articles: [], plan: null, onOpenFinding: () => {},
  }));
  assert.match(html, /Synthetic finding/);
  assert.doesNotMatch(html, /Bulgunun nesnesini mizanpaj alanında aç/);
});

test('Story finding with a referenced frame on a missing spread does not expose a broken route', () => {
  const malformed = report('story-syn');
  malformed.spreads = [];
  assert.equal(resolveFindingWorkspaceSelection(malformed, 'story-syn'), null);
  const html = renderToStaticMarkup(React.createElement(QualityControlView, {
    idmlReports: { 'synthetic-idml': malformed }, articles: [], plan: null, onOpenFinding: () => {},
  }));
  assert.match(html, /Synthetic finding/);
  assert.doesNotMatch(html, /Bulgunun nesnesini mizanpaj alanında aç/);
});

test('orphan Story finding without any spread or frame stays plain text', () => {
  const unsafe = report('story-syn');
  unsafe.stories[0] = { ...unsafe.stories[0], isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [], referencedOnMasterSpreadIds: [] };
  assert.equal(resolveFindingWorkspaceSelection(unsafe, 'story-syn'), null);
  const html = renderToStaticMarkup(React.createElement(QualityControlView, {
    idmlReports: { 'synthetic-idml': unsafe }, articles: [], plan: null, onOpenFinding: () => {},
  }));
  assert.match(html, /Synthetic finding/);
  assert.doesNotMatch(html, /Bulgunun nesnesini mizanpaj alanında aç/);
});

test('unsafe Story context is readable but its semantic validation action is disabled', () => {
  const unsafe = report('frame-syn');
  unsafe.stories[0] = { ...unsafe.stories[0], isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] };
  const html = renderToStaticMarkup(React.createElement(LayoutWorkspaceView, {
    projectId: 'project-syn', files: [{ fileId: 'synthetic-idml', originalName: 'synthetic.idml', kind: 'idml', isSampleData: true }],
    idmlReports: { 'synthetic-idml': unsafe }, articles: [], onValidateOperation: async () => ({ valid: false }), onRequestAISuggestion: async () => {}, aiAvailable: false, isBusy: false,
  } as never));
  assert.match(html, /Yetim|ORPHAN/);
  assert.match(html, /<button type="button" disabled=""[^>]*>Seçili Öyküyü \(story-syn\) Doğrula<\/button>/);
});

test('issue-plan navigation appears only for an existing Story and spread target', () => {
  const plan = { schemaVersion: '1.0.0', planId: 'plan-syn', projectId: 'project-syn', publicationId: 'pub-syn', issueTitle: 'Sentetik', issueNumber: '1', version: 1, updatedAt: '2026-10-25T00:00:00Z', status: 'proposed', targetPageBudget: 8, articles: [{ articleId: 'article-syn', position: 1, sectionLabel: 'Bölüm', archetypeCandidates: ['arch-syn'], estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' }, targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-syn', bindingStatus: 'inferred', locked: false, reviewRequired: false }], createdBy: 'sample-seed', nativeLayoutVerified: false, isSampleData: true } as never;
  const props = { plan, articles: [], archetypes: [], idmlReports: { 'synthetic-idml': report('frame-syn') }, onSavePlan: async () => ({ warnings: [] }), onOpenLayoutSelection: () => {}, isBusy: false };
  const mapped = renderToStaticMarkup(React.createElement(IssuePlannerView, props));
  assert.match(mapped, /Öykü akışını ve Story hedefini mizanpajda incele/);
  assert.match(mapped, /aria-label="Öykü akışını ve Story hedefini mizanpajda incele: article-syn"/);
  const unsafeReport = report('frame-syn');
  unsafeReport.stories[0] = { ...unsafeReport.stories[0], isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [] };
  const unsupported = renderToStaticMarkup(React.createElement(IssuePlannerView, { ...props, idmlReports: { 'synthetic-idml': unsafeReport } }));
  assert.doesNotMatch(unsupported, /Öykü akışını ve Story hedefini mizanpajda incele/);
  const staleSpreadReport = report('frame-syn');
  staleSpreadReport.spreads = [];
  staleSpreadReport.stories[0] = { ...staleSpreadReport.stories[0], referencedByFrameIds: [], referencedOnSpreadIds: ['spread-deleted'] };
  const stale = renderToStaticMarkup(React.createElement(IssuePlannerView, { ...props, idmlReports: { 'synthetic-idml': staleSpreadReport } }));
  assert.doesNotMatch(stale, /Öykü akışını ve Story hedefini mizanpajda incele/);
});

test('resolveWorkspaceArticleBinding classifies bound, unbound, ambiguous, unsafe-story, and no-story states', () => {
  const currentReport = report('frame-syn');
  // Direct selection on a uniquely bound safe story auto-resolves to bound.
  assert.deepEqual(
    resolveWorkspaceArticleBinding(undefined, 'synthetic-idml', 'story-syn', linkedPlan, currentReport),
    { status: 'bound', articleId: 'article-syn', candidateArticleIds: ['article-syn'] },
  );
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-syn', linkedPlan, currentReport), 'article-syn');

  // Switching from another article to a uniquely bound safe story resolves to the target story's article.
  assert.deepEqual(
    resolveWorkspaceArticleBinding('article-other', 'synthetic-idml', 'story-syn', linkedPlan, currentReport),
    { status: 'bound', articleId: 'article-syn', candidateArticleIds: ['article-syn'] },
  );

  // Multiple planned articles targeting one safe story produce ambiguous with all candidates until disambiguated.
  const ambiguousPlan = {
    articles: [
      { articleId: 'article-1', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-syn' },
      { articleId: 'article-2', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-syn' },
    ],
  } as never;
  assert.deepEqual(
    resolveWorkspaceArticleBinding(undefined, 'synthetic-idml', 'story-syn', ambiguousPlan, currentReport),
    { status: 'ambiguous', candidateArticleIds: ['article-1', 'article-2'] },
  );
  assert.equal(resolveSupportedWorkspaceArticleId(undefined, 'synthetic-idml', 'story-syn', ambiguousPlan, currentReport), undefined);
  assert.deepEqual(
    resolveWorkspaceArticleBinding('article-2', 'synthetic-idml', 'story-syn', ambiguousPlan, currentReport),
    { status: 'bound', articleId: 'article-2', candidateArticleIds: ['article-1', 'article-2'] },
  );
  assert.equal(resolveSupportedWorkspaceArticleId('article-2', 'synthetic-idml', 'story-syn', ambiguousPlan, currentReport), 'article-2');

  // Safe story with zero matching planned articles or missing plan produces unbound.
  const emptyPlan = { articles: [] } as never;
  assert.deepEqual(
    resolveWorkspaceArticleBinding(undefined, 'synthetic-idml', 'story-syn', emptyPlan, currentReport),
    { status: 'unbound', candidateArticleIds: [] },
  );
  assert.deepEqual(
    resolveWorkspaceArticleBinding(undefined, 'synthetic-idml', 'story-syn', null, currentReport),
    { status: 'unbound', candidateArticleIds: [] },
  );

  // Orphan, hidden-only, and master-spread-only stories always return unsafe-story with no candidates.
  for (const storyContext of ['orphan', 'hidden-only', 'master-spread-only'] as const) {
    const unsafeReport = {
      ...currentReport,
      stories: [{ ...currentReport.stories[0]!, isActive: false, storyContext, editSafety: 'unsupported-read-only' }],
    } as IdmlInspectionReport;
    assert.deepEqual(
      resolveWorkspaceArticleBinding('article-1', 'synthetic-idml', 'story-syn', ambiguousPlan, unsafeReport),
      { status: 'unsafe-story', candidateArticleIds: [] },
      `${storyContext} story must never expose disambiguation candidates`,
    );
  }

  // Missing story, mismatched file, or unknown story returns no-story.
  assert.deepEqual(
    resolveWorkspaceArticleBinding('article-syn', 'synthetic-idml', undefined, linkedPlan, currentReport),
    { status: 'no-story', candidateArticleIds: [] },
  );
  assert.deepEqual(
    resolveWorkspaceArticleBinding('article-syn', 'other-idml', 'story-syn', linkedPlan, currentReport),
    { status: 'no-story', candidateArticleIds: [] },
  );
  assert.deepEqual(
    resolveWorkspaceArticleBinding('article-syn', 'synthetic-idml', 'missing-story', linkedPlan, currentReport),
    { status: 'no-story', candidateArticleIds: [] },
  );
});

test('DesignerContextSummary surfaces unbound and ambiguous states without mislabeling unsafe stories', () => {
  const unboundHtml = renderToStaticMarkup(React.createElement(DesignerContextSummary, {
    fileName: 'synthetic.idml', spreadId: 'spread-syn', storyId: 'story-syn',
    storyContext: 'document-active', storyEditSafety: 'safe-editable', bindingStatus: 'unbound', candidateArticleCount: 0,
  }));
  assert.match(unboundHtml, /Planlı makaleye bağlı değil/);

  const ambiguousHtml = renderToStaticMarkup(React.createElement(DesignerContextSummary, {
    fileName: 'synthetic.idml', spreadId: 'spread-syn', storyId: 'story-syn',
    storyContext: 'document-active', storyEditSafety: 'safe-editable', bindingStatus: 'ambiguous', candidateArticleCount: 2,
  }));
  assert.match(ambiguousHtml, /Belirsiz \(2 aday makale\)/);

  const unsafeHtml = renderToStaticMarkup(React.createElement(DesignerContextSummary, {
    fileName: 'synthetic.idml', spreadId: 'spread-syn', storyId: 'orphan-story',
    storyContext: 'orphan', storyEditSafety: 'unsupported-read-only', bindingStatus: 'ambiguous', candidateArticleCount: 2,
  }));
  assert.match(unsafeHtml, /Salt okunur; düzenleme hedefi değildir/);
  assert.doesNotMatch(unsafeHtml, /aday makale/);
});

test('StoryFlowReviewPanel renders state-specific Turkish diagnostics and inline candidate picker', () => {
  const unboundHtml = renderToStaticMarkup(React.createElement(StoryFlowReviewPanel, {
    projectId: 'project-syn', storyId: 'story-syn', bindingStatus: 'unbound',
  }));
  assert.match(unboundHtml, /herhangi bir makaleyle eşleştirilmemiş/);
  assert.doesNotMatch(unboundHtml, /Sayı Planlayıcı’dan bir makale ve Story seçerek/);

  const unsafeHtml = renderToStaticMarkup(React.createElement(StoryFlowReviewPanel, {
    projectId: 'project-syn', storyId: 'orphan-story', bindingStatus: 'unsafe-story',
    candidateArticles: [{ articleId: 'article-1', title: 'Birinci' }],
    onSelectCandidateArticle: () => {},
  }));
  assert.match(unsafeHtml, /etkin ve güvenli bir belge akışı hedefi değil/);
  assert.doesNotMatch(unsafeHtml, /story-flow-candidate-article/);

  const ambiguousHtml = renderToStaticMarkup(React.createElement(StoryFlowReviewPanel, {
    projectId: 'project-syn', storyId: 'story-syn', bindingStatus: 'ambiguous',
    candidateArticles: [
      { articleId: 'article-1', title: 'Birinci Makale' },
      { articleId: 'article-2', title: 'İkinci Makale' },
    ],
    onSelectCandidateArticle: () => {},
  }));
  assert.match(ambiguousHtml, /birden fazla makaleyle eşleşiyor/);
  assert.match(ambiguousHtml, /for="story-flow-candidate-article"/);
  assert.match(ambiguousHtml, /id="story-flow-candidate-article"/);
  assert.match(ambiguousHtml, /Birinci Makale \(article-1\)/);
  assert.match(ambiguousHtml, /İkinci Makale \(article-2\)/);

  const noStoryHtml = renderToStaticMarkup(React.createElement(StoryFlowReviewPanel, {
    projectId: 'project-syn', bindingStatus: 'no-story',
  }));
  assert.match(noStoryHtml, /etkin bir Story seçin/);
});

test('buildSemanticTestEditOperation binds sourceArticleId to resolved story article and omits it when unbound or unsafe', () => {
  const currentReport = report('frame-syn');
  const multiArticlePlan = {
    articles: [
      { articleId: 'article-first', targetIssueFileId: 'synthetic-idml', targetStoryId: 'other-story' },
      { articleId: 'article-target', targetIssueFileId: 'synthetic-idml', targetStoryId: 'story-syn' },
    ],
  } as never;

  const boundOp = buildSemanticTestEditOperation({
    report: currentReport,
    targetStoryId: 'story-syn',
    selectedFrameId: 'frame-syn',
    plan: multiArticlePlan,
    bindingConfirmed: true,
  });
  assert.equal(boundOp.sourceArticleId, 'article-target');

  const unboundOp = buildSemanticTestEditOperation({
    report: currentReport,
    targetStoryId: 'story-syn',
    plan: { articles: [{ articleId: 'article-first', targetIssueFileId: 'synthetic-idml', targetStoryId: 'other-story' }] } as never,
    bindingConfirmed: true,
  });
  assert.equal(unboundOp.sourceArticleId, undefined);
  assert.equal('sourceArticleId' in unboundOp, false);

  const orphanReport = {
    ...currentReport,
    stories: [{ ...currentReport.stories[0]!, isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only' }],
  } as IdmlInspectionReport;
  const unsafeOp = buildSemanticTestEditOperation({
    report: orphanReport,
    targetStoryId: 'story-syn',
    explicitArticleId: 'article-target',
    plan: multiArticlePlan,
    bindingConfirmed: true,
  });
  assert.equal(unsafeOp.sourceArticleId, undefined);
  assert.equal('sourceArticleId' in unsafeOp, false);
});
