import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import { VersionedIssuePlanSchema } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { eligibleStories, prepareBindings, storyRef } from '../src/server/agent-layout.ts';
import { designSignals, rankIssueTemplates, uniqueRankedTemplate } from '../src/server/issue-template-ranking.ts';
import { OrderedLayout, orderedLayout } from '../src/server/production/drafts.ts';
import { templateRemainders } from '../src/server/template-remainders.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const first = '[[FOLIOWEAVE_ARTICLE_1]]';
const second = '[[FOLIOWEAVE_ARTICLE_2]]';
const contents = '[[FOLIOWEAVE_CONTENTS]]';
const body = 'İlk yazı için kaynak metnin tüm satırları ve yazar adları korunmalıdır. '.repeat(3);
const pkg = 'xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"';

async function layout(texts: string[], styles: string[] = [], variant = 'A') {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('turkish-multipage-base'));
  zip.remove('Spreads/');
  zip.remove('Stories/');
  const references = texts.map((text, i) => {
    const story = 's' + i;
    const spread = 'sp' + i;
    const style = styles[i] ?? 'Govde_Metin';
    zip.file('Stories/Story_' + story + '.xml', `<idPkg:Story ${pkg}><Story Self="${story}">
      <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}">
        <CharacterStyleRange><Content>${text}</Content></CharacterStyleRange>
      </ParagraphStyleRange></Story></idPkg:Story>`);
    zip.file('Spreads/Spread_' + spread + '.xml', `<idPkg:Spread ${pkg}><Spread Self="${spread}">
      <Page Self="pg${i}" Name="${i + 1}" GeometricBounds="0 0 800 600" ItemTransform="1 0 0 1 0 0"/>
      <TextFrame Self="tf${i}" ParentStory="${story}" PreviousTextFrame="n" NextTextFrame="n"
        GeometricBounds="50 30 740 570" ItemTransform="1 0 0 1 0 0"><TextFramePreference TextColumnCount="2"/></TextFrame>
      </Spread></idPkg:Spread>`);
    return `<idPkg:Spread src="Spreads/Spread_${spread}.xml"/><idPkg:Story src="Stories/Story_${story}.xml"/>`;
  });
  zip.file('designmap.xml', `<Document ${pkg} DOMVersion="19.0" Self="doc${variant}">
    <idPkg:Styles src="Resources/Styles.xml"/>${references.join('')}</Document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function manuscript(text: string) {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const paragraphs = [['Title', 'Günlük'], ['Author', 'Ada A.'], ['Author', 'Bora B.'], ['Body', text]];
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    ${paragraphs.map(([style, value]) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${value}</w:t></w:r></w:p>`).join('')}
  </w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function fixture(t: TestContext, count = 1) {
  const directory = await mkdtemp(join(tmpdir(), 'fw-template-p31-'));
  const repo = await createLeasedTestProjectRepository(directory);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
    await rm(directory, { recursive: true, force: true });
  });
  const { projectId } = repo.createProject({ name: 'Sayı', publicationTitle: 'Dergi' });
  const articles = [];
  for (let position = 1; position <= count; position++) {
    const { article } = await repo.ingestBuffer(projectId, position + '.docx', await manuscript(body + position), false);
    assert.ok(article);
    articles.push({
      articleId: article.articleId, position, sectionLabel: 'Yazılar', archetypeCandidates: ['unassigned-archetype'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned', locked: false, reviewRequired: true,
    });
  }
  const plan = VersionedIssuePlanSchema.parse({
    schemaVersion: '1.0.0', projectId, publicationId: 'synthetic', planId: 'test-plan',
    issueTitle: 'Dergi', issueNumber: '1', version: 1, updatedAt: '2026-12-30T00:00:00.000Z',
    status: 'proposed', targetPageBudget: 16, articles, createdBy: 'user-authored',
    nativeLayoutVerified: false, isSampleData: false,
  });
  repo.saveIssuePlan(plan);
  const key = { projectId, planId: plan.planId, expectedVersion: 1 };
  let counter = 0;
  async function ingest(bytes: Buffer) {
    const { file } = await repo.ingestBuffer(projectId, ++counter + '.idml', bytes, false);
    const report = repo.getIdmlReport(file.fileId)!;
    const ref = { fileId: file.fileId, sourceSha256: file.sha256 };
    const selection = { ...key, layoutFileId: ref.fileId, layoutSha256: ref.sourceSha256 };
    const result = orderedLayout(repo, OrderedLayout.parse(selection));
    return { ref, report, result, selection };
  }
  return { repo, key, ingest, plan };
}

test('P30–31 ordered and ranked templates bind two different manuscripts, preserve both bylines and reserve the TOC', async t => {
  const { repo, key, ingest, plan } = await fixture(t, 2);
  const clean = await ingest(await layout([contents, first, second]));
  const stale = await ingest(await layout([contents, first, second, 'Eski yazar'], ['', '', '', 'Byline']));
  assert.deepEqual(clean.result.items.map(item => item.bylines), [2, 2]);
  const draft = clean.result.draft;
  assert.ok(draft, JSON.stringify(clean.result.conflicts));
  assert.deepEqual(draft.assignments.map(a => a.storyRef), ['s1', 's2'].map(id => storyRef(clean.report, id)));
  assert.equal(eligibleStories(clean.report).size, 2);
  const projected = prepareBindings(repo, draft);
  assert.deepEqual(projected.plan.articles.map(a => a.bindingStatus), ['inferred', 'inferred']);
  assert.deepEqual(repo.getIssuePlan(plan.planId), plan);
  assert.throws(() => prepareBindings(repo, { ...draft, assignments: [
    { ...draft.assignments[0], storyRef: storyRef(clean.report, 's0') },
  ] }), /UNSAFE_BINDING/);
  assert.throws(() => prepareBindings(repo, { ...draft, assignments: [
    { ...draft.assignments[0], storyRef: storyRef(clean.report, 's2') },
  ] }), /UNSAFE_BINDING/);
  assert.equal(stale.result.draft, null);
  assert.ok(stale.result.conflicts.includes('UNEXPLAINED_VISIBLE_TEXT:1'));
  const ranking = { ...key, references: [stale.ref, clean.ref], view: 'ranking' as const, offset: 0 };
  const ranked = rankIssueTemplates(repo, ranking);
  assert.deepEqual(rankIssueTemplates(repo, ranking), ranked);
  const selected = uniqueRankedTemplate(ranked.items);
  assert.equal(selected?.fileId, clean.ref.fileId);
  assert.equal(selected?.numberedTargets, 2);
  assert.equal(selected?.comparableStoryLengths, 0);
  assert.equal(selected?.remainingText, 0);
  assert.equal(ranked.nativeLayoutVerified, false);
  assert.throws(() => rankIssueTemplates(repo, { ...ranking, expectedVersion: 2 }), /INVALID_TEMPLATE_COMPARISON/);
  const signals = [...designSignals(clean.report).values()];
  assert.ok(signals.some(row => row.kind === 'body-frame-insets'));
  assert.ok(signals.some(row => row.kind === 'editorial-role' && row.untrustedLabel === 'body'));
});

test('P31 leaves ties, conflicting role, reused marker and identical layout evidence for review', async t => {
  const { repo, ingest, key } = await fixture(t);
  const tied = await ingest(await layout([body, body]));
  assert.equal(tied.result.draft, null);
  assert.deepEqual(tied.result.conflicts, ['EQUAL_SCORE']);
  const role = await ingest(await layout([body], ['Şiir']));
  assert.deepEqual(role.result.conflicts, ['EDITORIAL_ROLE_MISMATCH']);
  const ad = await ingest(await layout([body], ['Reklam']));
  assert.deepEqual(ad.result.conflicts, ['RESERVED_EDITORIAL_ROLE']);
  const duplicate = await ingest(await layout([first, first]));
  assert.deepEqual(duplicate.result.conflicts, ['DUPLICATE_ARTICLE_PLACEHOLDER']);
  assert.ok(templateRemainders(duplicate.report, ['s0', 's1']).summary.blockingReasons
    .includes('INVALID_ARTICLE_PLACEHOLDERS:1'));
  const prefix = await ingest(await layout([first + ' ' + body]));
  assert.equal(prefix.result.draft, null);
  const left = await ingest(await layout([first]));
  const right = await ingest(await layout([first], [], 'B'));
  const result = rankIssueTemplates(repo, { ...key, references: [left.ref, right.ref], view: 'ranking', offset: 0 });
  assert.equal(uniqueRankedTemplate(result.items), null);
  assert.ok(result.items.every(row => 'equalScore' in row && row.equalScore));
});

test('P31 does not award a contested Story to the first manuscript or use a reserved position', async t => {
  const { repo, ingest } = await fixture(t, 2);
  const single = await ingest(await layout([body]));
  assert.deepEqual(single.result.items.map(item => item.reason), ['STORY_CONFLICT', 'STORY_CONFLICT']);
  assert.equal(single.result.draft, null);
  const numbered = await ingest(await layout([first, second]));
  const restricted = orderedLayout(repo, OrderedLayout.parse({ ...numbered.selection, reservedPages: [1] }));
  assert.equal(restricted.draft, null);
  assert.ok(restricted.conflicts.includes('ARTICLE_PLACEHOLDER_UNAVAILABLE'));
});

test('P30 only a single active verified contents marker is exempt and ineligible old images stay visible', async () => {
  const report = await inspectIdmlBuffer(await layout([contents, first]), { fileId: 'layout', fileName: 'layout.idml' });
  const clean = templateRemainders(report, ['s1']);
  assert.equal(clean.summary.placementBlocked, false);
  const hidden = structuredClone(report);
  hidden.textFrames[0].isVisible = false;
  assert.equal(templateRemainders(hidden, ['s1']).summary.otherWithText, 1);
  const duplicate = await inspectIdmlBuffer(await layout([contents, contents]), { fileId: 'dupe', fileName: 'dupe.idml' });
  assert.equal(templateRemainders(duplicate, []).summary.visibleWithText, 2);
  const image = (await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('minimal-valid'), {
    fileId: 'image', fileName: 'image.idml',
  })).imageFrames[0];
  report.imageFrames = [
    { ...image, isVisible: false },
    { ...image, frameId: 'parent', spreadType: 'master-spread' },
    { ...image, frameId: 'embedded', linkedResourceUri: null, resolutionConfidence: 'ambiguous' },
    { ...image, frameId: 'blank', linkedResourceUri: null, emptyGraphicRectangle: true },
  ];
  const old = templateRemainders(report, ['s1']);
  assert.equal(old.summary.unexplainedImageLeftovers, 3);
  assert.equal(old.summary.placementBlocked, true);
  assert.equal(templateRemainders(report, ['s1'], {
    confirmedImageFrameRefs: old.imageRemainders.map(image => image.frameRef),
  }).summary.unexplainedImageLeftovers, 3);
});
