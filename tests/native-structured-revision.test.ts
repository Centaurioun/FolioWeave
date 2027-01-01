import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { prepareBindings, storyRef } from '../src/server/agent-layout.ts';
import { buildIssueDraft } from '../src/server/agent-proposal-actions.ts';
import { prepareRevision } from '../src/server/issue-revision.ts';
import { nativeRevisionInput, nativeRevisionPreview, retouchedLayout } from '../src/server/production/retouched-layout.ts';
import { resolveNativeWordLayout, resolveNativeWordStyles } from '../src/server/production/neon106/native-word-layout.ts';
import { executeAllSelectiveRevisions } from '../src/server/production/neon106/native-stage-document.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';
import { mergeRevisionArticle, nativeRevisionText } from '../src/server/production/revision-native-structures.ts';
import { computeThreeWayEditorialMerge } from '../src/server/production/revision-alignment.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { projectNativeWordStructures } from '../src/server/production/native-word-structures.ts';
import { nextRunStep, Recipe, saveRecipe } from '../src/server/production/run.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';

const oldText = 'İlk 🪶 metin';
const newText = 'Yeni 🪶 metin';
const namespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const p = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';
const box = '<w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/>' +
  '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
  '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent>' + p('Kutu') + '</w:txbxContent></wps:txbx>' +
  '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/></wps:wsp></wp:inline></w:drawing>';

async function word(text: string, cell = 'Hücre') {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  zip.file('word/document.xml', '<w:document xmlns:w="' + namespace +
    '" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' + p(text) +
    '<w:p><w:r><w:t>Önce</w:t><w:footnoteReference w:id="2"/><w:t>sonra</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc>' + p(cell) + '</w:tc></w:tr></w:tbl>' +
    '<w:p><w:r><w:t>Bak</w:t>' + box + '</w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Vurgu</w:t></w:r></w:p>' + p('Son') +
    '</w:body></w:document>');
  zip.file('word/footnotes.xml', '<w:footnotes xmlns:w="' + namespace + '"><w:footnote w:id="2">' +
    '<w:p><w:r><w:footnoteRef/><w:t>Not</w:t></w:r></w:p></w:footnote></w:footnotes>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

const range = (content: string) => '<ParagraphStyleRange><CharacterStyleRange>' +
  content + '</CharacterStyleRange></ParagraphStyleRange>';
const content = (text: string) => '<Content>' + text + '</Content>';
const story = (id: string, body: string) =>
  '<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="' + id + '">' +
  body + '</Story></idPkg:Story>';

async function returnedLayout(template: Buffer, change?: [string, string]) {
  const zip = await JSZip.loadAsync(template);
  const map = await zip.file('designmap.xml')!.async('string');
  zip.file('designmap.xml', map.replace('</Document>', '<idPkg:Story src="Stories/Story_box.xml"/></Document>'));
  const body = [
    content(oldText),
    content('Önce') + '<Footnote>' + range(content('Not')) + '</Footnote>' + content('sonra'),
    '<Table><Cell Name="0:0">' + range(content('Hücre')) + '</Cell></Table>',
    content('Bak') + '<TextFrame Self="k" ParentStory="box"/>',
    content('Vurgu'),
    content('Rötuş'),
  ].map((row, index) => range(row + (index === 5 ? '' : '<Br/>'))).join('');
  const transform = (text: string) => change ? text.replace(...change) : text;
  zip.file('Stories/Story_u201.xml', transform(story('u201', body)));
  zip.file('Stories/Story_box.xml', transform(story('box', range(content('Kutu')))));
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function fixture(t: test.TestContext, cell?: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-revision-')));
  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
    await rm(root, { recursive: true, force: true });
  });
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'Revision', publicationTitle: 'Fixture' });
  const template = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const upload = async (file: string, bytes: Buffer) => (await repo.ingestBuffer(projectId, file, bytes, false)).file;
  const layoutFile = await upload('template.idml', template);
  const layout = { layoutFileId: layoutFile.fileId, layoutSha256: layoutFile.sha256 };
  const ref = storyRef(repo.getIdmlReport(layoutFile.fileId)!, 'u201');
  const original = await upload('old.docx', await word(oldText));
  const revised = await upload('new.docx', await word(newText, cell));
  const source = (file: typeof original) => ({ fileId: file.fileId, sourceSha256: file.sha256 });
  const draft = buildIssueDraft(repo, {
    kind: 'create_issue', projectId, issueTitle: 'Fixture', issueNumber: '1',
    targetPageBudget: 16, manuscripts: [{ ...source(original), section: 'Test' }],
  });
  function bind(plan: typeof draft.plan, file: typeof original) {
    repo.saveIssuePlan(plan);
    const result = prepareBindings(repo, {
      projectId, planId: plan.planId, expectedVersion: plan.version, ...layout,
      assignments: [{ ...source(file), storyRef: ref }],
    }, true);
    repo.saveIssuePlan(result.plan);
    return result.plan;
  }
  const base = bind(draft.plan, original);
  const revision = await prepareRevision(repo, {
    projectId, planId: base.planId, expectedVersion: base.version,
    replacements: [{ position: 1, originalSha256: original.sha256, ...source(revised) }],
  });
  const plan = bind(revision.plan, revised);
  const key = { projectId, planId: plan.planId, expectedVersion: plan.version };
  const { runRef } = await saveRecipe(root, repo, Recipe.parse({
    requestKey: randomUUID(), layout, source: { kind: 'existing', ...key }, nativeWordStructures: true,
  }), { mode: 'explicit-unfenced', reason: 'unit-test' });
  async function retouched(change?: [string, string]) {
    const file = await upload('return.idml', await returnedLayout(template, change));
    return { ...key, layoutFileId: file.fileId, layoutSha256: file.sha256 };
  }
  const article = repo.getArticle(plan.articles[0].articleId)!;
  const sourceDocxBytes = repo.getFileBuffer(article.sourceFileId)!;
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes });
  const blocks = await projectNativeWordStructures(sourceDocxBytes, compiled, { templateTypography: true });
  return { repo, plan, root, selection: { projectId, runRef }, retouched, blocks, articleId: article.articleId };
}

test('P38 native recipe keeps the old proof separate from the selected new paragraph', async t => {
  const { repo, root, selection, plan, retouched, blocks, articleId } = await fixture(t);
  const step = await nextRunStep(root, repo, selection, { FOLIOWEAVE_LOCAL_MODE: 'auto' });
  assert.equal(step.view.stage, 'native_compose', JSON.stringify(step.view));
  const bound = await resolveNativeWordLayout(root, repo, selection, plan);
  assert.ok(bound);
  const run = { root, repo, selection, plan };
  const before = resolveNativeWordStyles(run, articleId, blocks, bound);
  assert.equal(before[0].text, oldText);
  const ledger = { stages: { three_way_revision: { status: 'running' } } } as NativeStageContext['ledger'];
  const after = resolveNativeWordStyles({ ...run, ledger }, articleId, blocks, bound);
  assert.equal(after[0].text, newText);
  assert.deepEqual(before.slice(1), after.slice(1));
  const input = await retouched();
  const preview = await nativeRevisionPreview(repo, input);
  assert.equal(preview.preservedCount, 1);
  assert.deepEqual(preview.editedPositions, [{ position: 1, paragraph: 1 }]);
  assert.ok(!JSON.stringify(preview).includes('Rötuş'));
  await assert.rejects(retouchedLayout(repo, input), /MANUAL_REVISION_REQUIRED/);
  const merged = await nativeRevisionInput(repo, input);
  assert.deepEqual(merged.expectedByPosition.get(1), [newText, 'Önce\u0004sonra', '\u0016', 'Bak\ufffc', 'Vurgu', 'Rötuş']);
  const article = mergeRevisionArticle({ blocks, articleId, targetStoryId: 'u201' }, merged.expectedByPosition.get(1)!);
  assert.deepEqual(article.blocks.slice(1, 5), blocks.slice(1, 5));
});

test('P38 altered nested text and simultaneous edits are held before dispatch', async t => {
  const { repo, retouched } = await fixture(t);
  for (const [value, paragraph] of [[oldText, 1], ['Not', 2], ['Hücre', 3], ['Kutu', 4], ['Vurgu', 5]] as const) {
    const input = await retouched([value, 'Fark']);
    await assert.rejects(nativeRevisionInput(repo, input), new RegExp('MANUAL_REVISION_REQUIRED_1_' + paragraph));
  }
});

test('P38 Word table changes block even initial native composition', async t => {
  const { root, repo, selection, plan } = await fixture(t, 'Yeni hücre');
  await assert.rejects(resolveNativeWordLayout(root, repo, selection, plan), /MANUAL_REVISION_REQUIRED_1_3/);
});
