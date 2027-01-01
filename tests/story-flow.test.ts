import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { estimateHeuristicPageRange, planWholeIssue, projectWholeIssueScheduleFromPlan, UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows, DEFAULT_TURKISH_TYPOGRAPHY_LOCK, planStoryContinuation, solveOverflowLayout } from '../packages/story-flow/src/index.ts';
import { digestIssueCompositionProposal, SCHEMA_VERSION, type StructuredArticle, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';

async function threadedReport() {
  return inspectIdmlBuffer(await buildSyntheticIdmlBuffer('threaded-story'), {
    fileId: 'synthetic-threaded',
    fileName: 'synthetic-threaded.idml',
    isSampleData: true,
  });
}

function article(overrides: Partial<StructuredArticle> = {}): StructuredArticle {
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'article-1',
    sourceFileId: 'docx-1',
    sourceFileName: 'article-1.docx',
    sourceSha256: 'b'.repeat(64),
    importedAt: '2026-11-07T00:00:00.000Z',
    editorialType: 'essay',
    title: 'Test article',
    subtitleCandidate: null,
    bylineCandidate: null,
    segments: [],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 1,
      preservedBlocks: 1,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 100,
      totalWordsExtracted: 20,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: true,
    ...overrides,
  };
}

function issuePlan(overrides: Partial<VersionedIssuePlan> = {}): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'project-1',
    publicationId: 'publication-1',
    issueTitle: 'Test issue',
    issueNumber: '1',
    version: 2,
    updatedAt: '2026-11-07T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 10,
    articles: [{
      articleId: 'article-1', position: 1, sectionLabel: 'Essay',
      archetypeCandidates: ['unassigned-archetype'],
      estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
      targetIssueFileId: 'synthetic-threaded', targetStoryId: 'u500',
      bindingStatus: 'confirmed', locked: false, reviewRequired: true,
    }],
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: true,
    ...overrides,
  };
}

async function continuationInput(
  report: Awaited<ReturnType<typeof threadedReport>>,
  overrides: {
    article?: StructuredArticle;
    plan?: VersionedIssuePlan;
    expectedPlanVersion?: number;
    expectedPlanDigest?: string;
    expectedArticleSha256?: string;
    expectedSourceIdmlSha256?: string;
    expectedTargetStoryId?: string;
    wholeIssueResult?: Parameters<typeof planStoryContinuation>[0]['wholeIssueResult'];
    sectionConstraints?: Parameters<typeof planStoryContinuation>[0]['sectionConstraints'];
    lockedArticles?: Parameters<typeof planStoryContinuation>[0]['lockedArticles'];
  } = {}
) {
  const sourceArticle = overrides.article ?? article();
  const sourcePlan = overrides.plan ?? issuePlan();
  return {
    report,
    article: sourceArticle,
    expectedArticleSha256: overrides.expectedArticleSha256 ?? sourceArticle.sourceSha256,
    plan: sourcePlan,
    expectedPlanDigest: overrides.expectedPlanDigest ?? await digestIssueCompositionProposal(sourcePlan),
    expectedPlanVersion: overrides.expectedPlanVersion ?? sourcePlan.version,
    expectedSourceIdmlSha256: overrides.expectedSourceIdmlSha256 ?? report.sha256,
    expectedTargetStoryId: overrides.expectedTargetStoryId ?? sourcePlan.articles.find((item) => item.articleId === sourceArticle.articleId)?.targetStoryId ?? '',
    ...(overrides.wholeIssueResult ? { wholeIssueResult: overrides.wholeIssueResult } : {}),
    ...(overrides.sectionConstraints ? { sectionConstraints: overrides.sectionConstraints } : {}),
    ...(overrides.lockedArticles ? { lockedArticles: overrides.lockedArticles } : {}),
  };
}

test('Story Flow proves the source ordered chain across pages and spreads', async () => {
  const report = await threadedReport();
  const pageIdMap: Record<string, string> = { p30: 'p33', p31: 'p30', p32: 'p31' };
  for (const spread of report.spreads) for (const page of spread.pages) page.pageId = pageIdMap[page.pageId] ?? page.pageId;
  const spreadIdMap: Record<string, string> = { u401: 'u402', u402: 'u401' };
  for (const spread of report.spreads) spread.spreadId = spreadIdMap[spread.spreadId] ?? spread.spreadId;
  for (const frame of report.textFrames) {
    frame.pageId = pageIdMap[frame.pageId ?? ''] ?? frame.pageId;
    frame.spreadId = spreadIdMap[frame.spreadId] ?? frame.spreadId;
  }
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.storyId, 'u500');
  assert.equal(flow.status, 'verified-structural-chain');
  assert.deepEqual(flow.orderedFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.deepEqual(flow.pageIds, ['p33', 'p30', 'p31']);
  assert.deepEqual(flow.spreadIds, ['u402', 'u401']);
  assert.equal(flow.continuationType, 'cross-spread');
  assert.equal(flow.nativeLayoutVerified, false);
});

test('Story Flow refuses to append disconnected frames as a valid chain', async () => {
  const report = await threadedReport();
  const original = report.textFrames[2];
  report.textFrames.push({ ...original, frameId: 'tf_disconnected', previousFrameId: null, nextFrameId: null });
  report.stories[0].referencedByFrameIds.push('tf_disconnected');
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'disconnected-chain');
  assert.deepEqual(flow.orderedFrameIds, []);
  assert.ok(flow.diagnostics.some((item) => item.code === 'disconnected-components'));
});

test('Story Flow does not choose among multiple heads', async () => {
  const report = await threadedReport();
  report.textFrames[0].nextFrameId = null;
  report.textFrames[1].previousFrameId = null;
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'disconnected-chain');
  assert.deepEqual(flow.orderedFrameIds, []);
  assert.ok(flow.diagnostics.some((item) => item.code === 'multiple-heads'));
});

test('Story Flow rejects cycles and non-reciprocal links', async () => {
  const report = await threadedReport();
  report.textFrames[0].previousFrameId = 'tf_chain_3';
  report.textFrames[2].nextFrameId = 'tf_chain_1';
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'cyclic-chain');
  assert.ok(flow.diagnostics.some((item) => item.code === 'cycle-detected'));
});

test('Story Flow identifies missing previous links and asymmetric next links', async () => {
  const missing = await threadedReport();
  missing.textFrames[1].previousFrameId = 'missing-previous';
  const missingFlow = analyzeStoryFlows(missing)[0];
  assert.equal(missingFlow.status, 'unsupported-chain');
  assert.ok(missingFlow.diagnostics.some((item) => item.code === 'missing-previous-frame'));

  const asymmetric = await threadedReport();
  asymmetric.textFrames[0].nextFrameId = 'tf_chain_3';
  const asymmetricFlow = analyzeStoryFlows(asymmetric)[0];
  assert.equal(asymmetricFlow.status, 'unsupported-chain');
  assert.ok(asymmetricFlow.diagnostics.some((item) => item.code === 'non-reciprocal-next-link'));
});

test('Story Flow reports unresolved page assignment as ambiguous without inventing a page', async () => {
  const report = await threadedReport();
  delete report.textFrames[1].pageId;
  delete report.textFrames[1].pageName;
  report.textFrames[1].geometry = {
    version: '1.0.0',
    coordinateFrame: 'spread-world',
    geometryResolution: 'ambiguous',
    pageAssignment: { status: 'ambiguous', candidatePageIds: ['p31', 'p32'] },
  };
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'ambiguous-chain');
  assert.deepEqual(flow.orderedFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.ok(flow.diagnostics.some((item) => item.code === 'ambiguous-page-assignment'));
  assert.deepEqual(flow.pageIds, ['p30', 'p32']);
  assert.equal(flow.pageAssignmentStatus, 'ambiguous');
  assert.equal(flow.geometryEvidenceStatus, 'ambiguous');
});

test('Story Flow reports unavailable and unsupported geometry without inventing bounds', async () => {
  const unavailable = await threadedReport();
  for (const frame of unavailable.textFrames) {
    frame.bounds = null;
    frame.rawBounds = null;
    frame.worldBounds = null;
    delete frame.geometry;
  }
  const unavailableFlow = analyzeStoryFlows(unavailable)[0];
  assert.equal(unavailableFlow.status, 'verified-structural-chain');
  assert.equal(unavailableFlow.geometryEvidenceStatus, 'unavailable');

  const resolvedWithoutCoordinates = await threadedReport();
  for (const frame of resolvedWithoutCoordinates.textFrames) {
    frame.bounds = null;
    frame.rawBounds = null;
    frame.worldBounds = null;
    frame.geometry = { version: '1.0.0', coordinateFrame: 'spread-world', geometryResolution: 'resolved' };
  }
  const metadataOnlyFlow = analyzeStoryFlows(resolvedWithoutCoordinates)[0];
  assert.equal(metadataOnlyFlow.status, 'verified-structural-chain');
  assert.equal(metadataOnlyFlow.geometryEvidenceStatus, 'unavailable');

  const polygonGeometry = await threadedReport();
  for (const frame of polygonGeometry.textFrames) {
    frame.bounds = null;
    frame.rawBounds = null;
    frame.worldBounds = null;
    frame.geometry = {
      version: '1.0.0',
      coordinateFrame: 'spread-world',
      geometryResolution: 'resolved',
      polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }],
    };
  }
  assert.equal(analyzeStoryFlows(polygonGeometry)[0].geometryEvidenceStatus, 'available');

  const unsupported = await threadedReport();
  unsupported.textFrames[1].geometry = { version: '1.0.0', coordinateFrame: 'spread-world', geometryResolution: 'unsupported' };
  const unsupportedFlow = analyzeStoryFlows(unsupported)[0];
  assert.equal(unsupportedFlow.status, 'unsupported-chain');
  assert.equal(unsupportedFlow.geometryEvidenceStatus, 'unsupported');
  assert.deepEqual(unsupportedFlow.orderedFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);

  const confidenceAmbiguous = await threadedReport();
  confidenceAmbiguous.textFrames[1].resolutionConfidence = 'ambiguous';
  const confidenceFlow = analyzeStoryFlows(confidenceAmbiguous)[0];
  assert.equal(confidenceFlow.status, 'ambiguous-chain');
  assert.equal(confidenceFlow.geometryEvidenceStatus, 'ambiguous');

  const approximate = await threadedReport();
  approximate.textFrames[1].resolutionConfidence = 'nested-group-approximate';
  const approximateFlow = analyzeStoryFlows(approximate)[0];
  assert.equal(approximateFlow.status, 'verified-structural-chain');
  assert.equal(approximateFlow.geometryEvidenceStatus, 'approximate');
});

test('Story Flow refuses frame page ownership that contradicts its spread', async () => {
  const report = await threadedReport();
  report.textFrames[1].pageId = 'p32';
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'unsupported-chain');
  assert.equal(flow.pageAssignmentStatus, 'unsupported');
  assert.ok(flow.diagnostics.some((item) => item.code === 'unsupported-page-assignment'));
});

test('Story Flow excludes inactive and master-only Stories from editable flow', async () => {
  const report = await threadedReport();
  report.stories[0].isActive = false;
  report.stories[0].storyContext = 'master-spread-only';
  const [flow] = analyzeStoryFlows(report);

  assert.equal(flow.status, 'unsupported-chain');
  assert.ok(flow.diagnostics.some((item) => item.code === 'ineligible-story'));
});

test('Story Flow rejects duplicate frame identities and unresolved links', async () => {
  const duplicate = await threadedReport();
  duplicate.textFrames.push({ ...duplicate.textFrames[0] });
  const duplicateFlow = analyzeStoryFlows(duplicate)[0];
  assert.equal(duplicateFlow.status, 'unsupported-chain');
  assert.ok(duplicateFlow.diagnostics.some((item) => item.code === 'duplicate-frame-id'));

  const dangling = await threadedReport();
  dangling.textFrames[0].nextFrameId = 'missing-frame';
  const danglingFlow = analyzeStoryFlows(dangling)[0];
  assert.equal(danglingFlow.status, 'unsupported-chain');
  assert.ok(danglingFlow.diagnostics.some((item) => item.code === 'missing-next-frame'));
});

test('Story Flow rejects links into another Story and hidden/orphan flow targets', async () => {
  const crossStory = await threadedReport();
  crossStory.textFrames.push({ ...crossStory.textFrames[2], frameId: 'other-story-frame', parentStoryId: 'other-story', previousFrameId: null, nextFrameId: null });
  crossStory.textFrames[0].nextFrameId = 'other-story-frame';
  const crossStoryFlow = analyzeStoryFlows(crossStory).find((flow) => flow.storyId === 'u500')!;
  assert.equal(crossStoryFlow.status, 'unsupported-chain');
  assert.ok(crossStoryFlow.diagnostics.some((item) => item.code === 'cross-story-link'));

  const hidden = await threadedReport();
  hidden.textFrames[0].isVisible = false;
  const hiddenFlow = analyzeStoryFlows(hidden)[0];
  assert.equal(hiddenFlow.status, 'unsupported-chain');
  assert.ok(hiddenFlow.diagnostics.some((item) => item.code === 'ineligible-story'));

  const orphan = await threadedReport();
  orphan.stories[0].isActive = false;
  orphan.stories[0].storyContext = 'orphan';
  const orphanFlow = analyzeStoryFlows(orphan)[0];
  assert.equal(orphanFlow.status, 'unsupported-chain');
});

test('continuation planning is deterministic, bounded, and marks new frames hypothetical', async () => {
  const report = await threadedReport();
  const input = await continuationInput(report);
  const first = await planStoryContinuation(input);
  const second = await planStoryContinuation(input);

  assert.equal(first.status, 'proposed');
  assert.deepEqual(first.alternatives.map((item) => item.proposalId), second.alternatives.map((item) => item.proposalId));
  assert.equal(first.alternatives.length, 2);
  const continuation = first.alternatives.find((item) => item.kind === 'review-required-continuation-page');
  assert.ok(continuation);
  assert.equal(continuation.sourcePlanVersion, 2);
  assert.equal(continuation.sourceIdmlSha256, report.sha256);
  assert.deepEqual(continuation.observedStructure.frameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.deepEqual(continuation.proposedStructure.hypotheticalFrameSlots, ['hypothetical-frame-slot-1']);
  assert.equal(continuation.nativeVerificationRequired, true);
  assert.equal(continuation.fitEvidence, 'requires-native-verification');
  assert.equal(continuation.sourcePlanDigest, input.expectedPlanDigest);
  assert.equal(continuation.oversetRisk, 'low-heuristic');
  assert.equal(continuation.observedStructure.pageAssignmentStatus, 'resolved');
  assert.equal(continuation.observedStructure.geometryEvidenceStatus, 'available');
  assert.equal(first.alternatives[0].fitEvidence, 'heuristic-unmeasured');
});

test('continuation planning refuses stale plan and source identities', async () => {
  const report = await threadedReport();
  const result = await planStoryContinuation(await continuationInput(report, { expectedPlanVersion: 1, expectedSourceIdmlSha256: 'f'.repeat(64) }));

  assert.equal(result.status, 'refused');
  assert.deepEqual(result.alternatives, []);
  assert.ok(result.diagnostics.some((item) => item.code === 'stale-plan-version'));
  assert.ok(result.diagnostics.some((item) => item.code === 'source-hash-mismatch'));

  const changedBinding = await planStoryContinuation(await continuationInput(report, { expectedArticleSha256: 'c'.repeat(64), expectedTargetStoryId: 'other-story' }));
  assert.ok(changedBinding.diagnostics.some((item) => item.code === 'article-hash-mismatch'));
  assert.ok(changedBinding.diagnostics.some((item) => item.code === 'story-binding-mismatch'));

  const changedPlan = issuePlan({ targetPageBudget: 9 });
  const changedPlanResult = await planStoryContinuation(await continuationInput(report, { plan: changedPlan, expectedPlanDigest: 'f'.repeat(64) }));
  assert.ok(changedPlanResult.diagnostics.some((item) => item.code === 'plan-digest-mismatch'));
});

test('continuation planning refuses additions across hard article locks or unsupported DOCX content', async () => {
  const report = await threadedReport();
  const lockedPlan = issuePlan({ articles: [{ ...issuePlan().articles[0], locked: true }] });
  const locked = await planStoryContinuation(await continuationInput(report, { plan: lockedPlan }));
  const unsupportedArticle = article({ lossAccounting: { ...article().lossAccounting, unsupportedBlocks: 1 } });
  const unsupported = await planStoryContinuation(await continuationInput(report, { article: unsupportedArticle }));

  assert.equal(locked.status, 'refused');
  assert.ok(locked.diagnostics.some((item) => item.code === 'locked-article'));
  assert.equal(unsupported.status, 'refused');
  assert.ok(unsupported.diagnostics.some((item) => item.code === 'unsupported-docx-content'));
});

test('continuation planning respects hard section locks and heuristic page budget', async () => {
  const report = await threadedReport();
  const lockedSection = await planStoryContinuation(await continuationInput(report, { sectionConstraints: [{ sectionId: 'essay', sectionLabel: 'Essay', locked: true }] }));
  const noRoomPlan = issuePlan({ targetPageBudget: 3 });
  const noRoom = await planStoryContinuation(await continuationInput(report, { plan: noRoomPlan }));

  assert.equal(lockedSection.status, 'refused');
  assert.ok(lockedSection.diagnostics.some((item) => item.code === 'locked-section'));
  assert.equal(noRoom.status, 'refused');
  assert.ok(noRoom.diagnostics.some((item) => item.code === 'page-budget-exhausted'));

  const parity = await planStoryContinuation(await continuationInput(report, { sectionConstraints: [{ sectionId: 'essay', sectionLabel: 'Essay', startPageParity: 'recto' }] }));
  assert.equal(parity.status, 'refused');
  assert.ok(parity.diagnostics.some((item) => item.code === 'whole-issue-schedule-required'));

  const mismatchedSectionBudget = await planStoryContinuation(await continuationInput(report, {
    sectionConstraints: [{ sectionId: 'localized-section-essay', sectionLabel: 'Deneme', maxPageBudget: 3 }],
  }));
  assert.equal(mismatchedSectionBudget.status, 'refused');
  assert.ok(mismatchedSectionBudget.diagnostics.some((item) => item.code === 'whole-issue-schedule-required'));
});

test('continuation planning passes the hypothetical page through the existing whole-issue optimizer', async () => {
  const report = await threadedReport();
  const sourceArticle = article();
  const wholeIssue = planWholeIssue({
    planId: 'plan-1', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Test issue', issueNumber: '1', targetPageBudget: 10,
    articles: [sourceArticle], version: 2, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
  });
  const plan = {
    ...wholeIssue.plan,
    articles: [{ ...wholeIssue.plan.articles[0], targetIssueFileId: report.fileId, targetStoryId: 'u500', bindingStatus: 'confirmed' as const }],
  };
  const input = await continuationInput(report, { article: sourceArticle, plan, wholeIssueResult: { ...wholeIssue, plan } });
  const result = await planStoryContinuation(input);

  assert.equal(result.status, 'proposed');
  assert.equal(result.alternatives[1].budgetImpact.pageDelta, 1);
  assert.equal(result.alternatives[1].budgetImpact.fitsHeuristicMaximum, true);

  const section = wholeIssue.sections[0];
  const parityConflict = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan,
    wholeIssueResult: { ...wholeIssue, plan },
    sectionConstraints: [{ sectionId: section.sectionId, sectionLabel: section.sectionLabel, lockedStartPage: 1, startPageParity: 'verso' }],
  }));
  assert.equal(parityConflict.status, 'refused');
  assert.ok(parityConflict.diagnostics.some((item) => item.code === 'optimizer-infeasible'));

  const initialSection = wholeIssue.sections[0];
  const lockedWholeIssue = planWholeIssue({
    planId: 'plan-locked', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Locked issue', issueNumber: '2', targetPageBudget: 10,
    articles: [sourceArticle], version: 3, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
    sectionConstraints: [{ sectionId: initialSection.sectionId, sectionLabel: initialSection.sectionLabel, locked: true }],
  });
  const lockedSection = lockedWholeIssue.sections[0];
  assert.equal(lockedSection.locked, true);
  const lockedPlan = {
    ...lockedWholeIssue.plan,
    articles: [{ ...lockedWholeIssue.plan.articles[0], targetIssueFileId: report.fileId, targetStoryId: 'u500', bindingStatus: 'confirmed' as const }],
  };
  const cannotWeakenLock = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan: lockedPlan,
    wholeIssueResult: { ...lockedWholeIssue, plan: lockedPlan },
    sectionConstraints: [{ sectionId: lockedSection.sectionId, sectionLabel: lockedSection.sectionLabel, locked: false }],
  }));
  assert.equal(cannotWeakenLock.status, 'refused');
  assert.ok(cannotWeakenLock.diagnostics.some((item) => item.code === 'locked-section'));
});

test('continuation planning rejects a schedule whose plan identity matches but placement ranges are stale', async () => {
  const report = await threadedReport();
  const sourceArticle = article();
  const wholeIssue = planWholeIssue({
    planId: 'plan-1', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Test issue', issueNumber: '1', targetPageBudget: 10,
    articles: [sourceArticle], version: 2, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
  });
  const plan = {
    ...wholeIssue.plan,
    articles: [{ ...wholeIssue.plan.articles[0], targetIssueFileId: report.fileId, targetStoryId: 'u500', bindingStatus: 'confirmed' as const,
      estimatedPages: { ...wholeIssue.plan.articles[0].estimatedPages, max: wholeIssue.plan.articles[0].estimatedPages.max + 4 } }],
  };
  const result = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan,
    wholeIssueResult: { ...wholeIssue, plan },
  }));

  assert.equal(result.status, 'refused');
  assert.deepEqual(result.alternatives, []);
  assert.ok(result.diagnostics.some((item) => item.code === 'whole-issue-schedule-mismatch'));

  const staleEmbeddedPlan = { ...wholeIssue, plan: wholeIssue.plan };
  const stalePlanResult = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan,
    wholeIssueResult: staleEmbeddedPlan,
  }));
  assert.equal(stalePlanResult.status, 'refused');
  assert.ok(stalePlanResult.diagnostics.some((item) => item.code === 'whole-issue-schedule-mismatch'));

  const corruptions: Array<[string, (schedule: typeof wholeIssue) => void]> = [
    ['duplicate placement', (schedule) => schedule.placements.push({ ...schedule.placements[0] })],
    ['missing placement', (schedule) => { schedule.placements.pop(); }],
    ['foreign placement', (schedule) => { schedule.placements[0].articleId = 'another-article'; }],
    ['section assignment', (schedule) => { schedule.placements[0].sectionLabel = 'Other'; }],
    ['page interval', (schedule) => { schedule.placements[0].endPageMax += 1; }],
    ['locked position', (schedule) => { schedule.placements[0].position += 1; }],
    ['lock state', (schedule) => { schedule.placements[0].locked = !schedule.placements[0].locked; }],
    ['section membership/order', (schedule) => { schedule.sections[0].articleIds = []; }],
    ['section page summary', (schedule) => { schedule.sections[0].estimatedMaxPages += 1; }],
    ['section start lock', (schedule) => { schedule.sections[0].lockedStartPage = schedule.sections[0].startPageMin + 1; }],
    ['section start parity', (schedule) => { schedule.sections[0].startPageParity = schedule.sections[0].startPageMin % 2 === 1 ? 'verso' : 'recto'; }],
    ['budget total', (schedule) => {
      schedule.budgetReport.totalMaxPages += 1;
      schedule.budgetReport.remainingMaxBudgetPages -= 1;
    }],
  ];
  for (const [label, corrupt] of corruptions) {
    const inconsistent = structuredClone(wholeIssue);
    corrupt(inconsistent);
    const rejected = await planStoryContinuation(await continuationInput(report, {
      article: sourceArticle,
      plan: wholeIssue.plan,
      wholeIssueResult: inconsistent,
    }));
    assert.equal(rejected.status, 'refused', `${label} should be refused`);
    assert.ok(rejected.diagnostics.some((item) => item.code === 'whole-issue-schedule-mismatch'), `${label} should give a schedule diagnostic`);
  }

  const fixedPageSchedule = planWholeIssue({
    planId: 'plan-fixed-pages', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Fixed pages', issueNumber: '3', targetPageBudget: 10,
    articles: [sourceArticle], version: 4, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
    lockedArticles: [{ articleId: sourceArticle.articleId, fixedPageCount: 5 }],
  });
  const fixedPlan = {
    ...fixedPageSchedule.plan,
    articles: [{ ...fixedPageSchedule.plan.articles[0], targetIssueFileId: report.fileId, targetStoryId: 'u500', bindingStatus: 'confirmed' as const }],
  };
  assert.notDeepEqual(fixedPageSchedule.placements[0].estimatedPages, fixedPageSchedule.placements[0].pageFitRecord.estimatedPages);
  const fixedResult = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan: fixedPlan,
    wholeIssueResult: { ...fixedPageSchedule, plan: fixedPlan },
    lockedArticles: [{ articleId: sourceArticle.articleId, fixedPageCount: 5 }],
  }));
  assert.equal(fixedResult.status, 'refused');
  assert.ok(fixedResult.diagnostics.some((item) => item.code === 'locked-article'));
  assert.ok(!fixedResult.diagnostics.some((item) => item.code === 'whole-issue-schedule-mismatch'));
});

test('continuation planning retains whole-issue section page budgets when caller omits duplicate constraints', async () => {
  const report = await threadedReport();
  const sourceArticle = article();
  const baseline = planWholeIssue({
    planId: 'plan-section-budget-base', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Section budget', issueNumber: '4', targetPageBudget: 10,
    articles: [sourceArticle], version: 5, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
  });
  const section = baseline.sections[0];
  const capped = planWholeIssue({
    planId: 'plan-section-budget', projectId: 'project-1', publicationId: 'publication-1',
    issueTitle: 'Section budget', issueNumber: '4', targetPageBudget: 10,
    articles: [sourceArticle], version: 5, updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([sourceArticle.articleId]),
    sectionConstraints: [{ sectionId: section.sectionId, sectionLabel: section.sectionLabel, maxPageBudget: section.estimatedMaxPages }],
  });
  assert.equal(capped.budgetReport.feasible, true);
  assert.equal(capped.sections[0].maxPageBudget, section.estimatedMaxPages);

  const plan = {
    ...capped.plan,
    articles: [{ ...capped.plan.articles[0], targetIssueFileId: report.fileId, targetStoryId: 'u500', bindingStatus: 'confirmed' as const }],
  };
  const result = await planStoryContinuation(await continuationInput(report, {
    article: sourceArticle,
    plan,
    wholeIssueResult: { ...capped, plan },
  }));
  assert.equal(result.status, 'refused');
  assert.ok(result.diagnostics.some((item) => item.code === 'section-budget-exceeded'));
});

test('solveOverflowLayout preserves Story Flow head-to-tail order when initialFrames arrive reversed and avoids reserved archive IDs', async () => {
  const report = await threadedReport();
  const flow = analyzeStoryFlows(report).find((entry) => entry.storyId === 'u500');
  assert.ok(flow && flow.status === 'verified-structural-chain');
  assert.ok(flow.orderedFrameIds.length >= 2);

  const storyFrames = report.textFrames.filter((frame) => frame.parentStoryId === 'u500' && frame.isVisible);
  const reversedFrames = [...storyFrames].reverse();
  const reservedFrameIds = report.textFrames.map((frame) => frame.frameId);
  const reservedPageIds = report.spreads.flatMap((spread) => spread.pages.map((page) => page.pageId));
  const reservedSpreadIds = report.spreads.map((spread) => spread.spreadId);

  const solved = solveOverflowLayout({
    storyId: 'u500',
    blocks: Array.from({ length: 5 }, (_, idx) => ({
      sourceBlockId: `block-${idx + 1}`,
      orderIndex: idx,
      role: 'body' as const,
      text: `Türkçe makale paragrafı ${idx + 1}: İstanbul, İzmir, Çanakkale ve Şanlıurfa üzerinden uzun metin akışı testi. `.repeat(2),
      styleName: 'Body',
      headingLevel: null,
    })),
    initialFrames: reversedFrames.map((frame, idx) => ({
      frameId: frame.frameId,
      pageIndex: idx,
      pageId: frame.pageId ?? 'p30',
      spreadId: frame.spreadId,
      widthPt: 200,
      heightPt: 90,
      columnCount: 1,
      columnGutterPt: 12,
    })),
    existingLinks: reversedFrames.map((frame) => ({
      frameId: frame.frameId,
      previousFrameId: frame.previousFrameId,
      nextFrameId: frame.nextFrameId,
    })),
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    existingTotalPageCount: report.counts.pages,
    reservedFrameIds: [...reservedFrameIds, 'cont-u500-frame-1'],
    reservedPageIds: [...reservedPageIds, 'cont-u500-page-1'],
    reservedSpreadIds: [...reservedSpreadIds, 'cont-u500-spread-1'],
    policy: {
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 8,
      targetPageBudget: report.counts.pages + 8,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 200,
        frameHeightPt: 90,
        columnCount: 1,
        columnGutterPt: 12,
      },
    },
  });

  assert.equal(solved.status, 'fit');
  assert.equal(solved.threadCheck.status, 'verified-structural-chain');
  assert.deepEqual(
    solved.binding.orderedFrameIds.slice(0, flow.orderedFrameIds.length),
    flow.orderedFrameIds
  );
  assert.ok(solved.generatedFrames.length >= 1);
  assert.equal(solved.generatedFrames[0]!.frameId, 'cont-u500-frame-2');
  assert.equal(solved.generatedPages[0]!.pageId, 'cont-u500-page-2');
  assert.equal(solved.generatedPages[0]!.spreadId, 'cont-u500-spread-2');
});

test('projectWholeIssueScheduleFromPlan preserves editorial order, single archetype picks, and tr-TR fallback section IDs', async () => {
  const report = await threadedReport();
  const artA = article({ articleId: 'art-a', title: 'Birinci Yazı', editorialType: 'essay' });
  const artB = article({ articleId: 'art-b', title: 'İkinci Yazı', editorialType: 'essay' });
  const artC = article({ articleId: 'art-c', title: 'Üçüncü Yazı', editorialType: 'essay' });
  const arch1 = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-essay-1',
    label: 'Deneme 1',
    description: 'Tek sütun deneme',
    sourceEvidence: [{ issueId: 'issue-1', pageIndex: 0, sourceFileHash: '1'.repeat(64) }],
    contentRole: 'essay' as const,
    expectedSlots: ['headline', 'body'],
    hardConstraints: [],
    softConstraints: [],
    adjustableGeometry: true,
    confidence: null,
    status: 'approved' as const,
  };
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-ui-edited',
    projectId: 'project-1',
    publicationId: 'publication-1',
    issueTitle: 'Editör Tarafından Düzenlenmiş Sayı',
    issueNumber: '12',
    version: 3,
    updatedAt: '2026-11-08T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 24,
    articles: [
      {
        articleId: artB.articleId,
        position: 1,
        sectionLabel: 'İSTANBUL Özel',
        archetypeCandidates: [arch1.archetypeId],
        estimatedPages: estimateHeuristicPageRange(artB, arch1),
        targetIssueFileId: report.fileId,
        targetStoryId: 'u500',
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: artA.articleId,
        position: 2,
        sectionLabel: 'IŞIK Dosyası',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: estimateHeuristicPageRange(artA),
        targetIssueFileId: null,
        targetStoryId: null,
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: artC.articleId,
        position: 3,
        sectionLabel: 'İSTANBUL Özel',
        archetypeCandidates: [arch1.archetypeId],
        estimatedPages: estimateHeuristicPageRange(artC, arch1),
        targetIssueFileId: null,
        targetStoryId: null,
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: false,
  };

  const projected = projectWholeIssueScheduleFromPlan({
    plan,
    articles: [artA, artB, artC],
    fallbackArchetypes: [arch1],
    knownArticleIds: new Set([artA.articleId, artB.articleId, artC.articleId]),
    knownArchetypeIds: new Set([arch1.archetypeId]),
    inspectedIdmlByFileId: new Map([[report.fileId, report]]),
  });

  assert.deepEqual(projected.placements.map((p) => p.articleId), [artB.articleId, artA.articleId, artC.articleId]);
  assert.deepEqual(projected.placements.map((p) => p.archetypeCandidates), [
    [arch1.archetypeId],
    [UNASSIGNED_ARCHETYPE_ID],
    [arch1.archetypeId],
  ]);
  assert.equal(projected.sections.length, 3);
  assert.match(projected.sections[0].sectionId, /istanbul-özel$/);
  assert.match(projected.sections[1].sectionId, /ışık-dosyası$/);
  assert.match(projected.sections[2].sectionId, /istanbul-özel-2$/);
  assert.equal(projected.nativeLayoutVerified, false);

  const continuation = await planStoryContinuation(await continuationInput(report, {
    article: artB,
    plan,
    wholeIssueResult: { ...projected, plan },
  }));
  assert.equal(continuation.status, 'proposed', JSON.stringify(continuation.diagnostics));
  assert.equal(continuation.alternatives.length, 2);

  // Unknown archetype must fail closed
  const badPlan: VersionedIssuePlan = {
    ...plan,
    articles: plan.articles.map((item, idx) => idx === 0 ? { ...item, archetypeCandidates: ['unknown-arch'] } : item),
  };
  assert.throws(() => projectWholeIssueScheduleFromPlan({
    plan: badPlan,
    articles: [artA, artB, artC],
    fallbackArchetypes: [arch1],
    knownArchetypeIds: new Set([arch1.archetypeId]),
  }), /MISSING_OR_UNSUPPORTED_ARCHETYPE/);
});
