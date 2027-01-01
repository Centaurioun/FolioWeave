import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer, FIXED_ZIP_DATE } from '../packages/fixtures/src/index.ts';
import { paragraphRef, prepareBindings, prepareComposition, storyRef, styleRef } from '../src/server/agent-layout.ts';
import { buildIssueDraft, proposalBaseline } from '../src/server/agent-proposal-actions.ts';
import { enqueueProposal } from '../src/server/agent-proposal-store.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { imageTargets, prepareImagePlan } from '../src/server/issue-image-plan.ts';
import { executeStandaloneAutoDraft } from '../src/server/mcp/standalone-auto-writer.ts';
import { projectNativeWordStructures } from '../src/server/production/native-word-structures.ts';
import { resolveNativeWordLayout, resolveNativeWordStyles } from '../src/server/production/neon106/native-word-layout.ts';
import { inspectNativeStages, nextRunStep, Recipe, saveRecipe } from '../src/server/production/run.ts';
import { styleConsensus } from '../src/server/production/style-consensus.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const auto = { FOLIOWEAVE_LOCAL_MODE: 'auto' };
const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const box = '<w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/>' +
  '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
  '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent><w:p><w:r><w:t>Kutu</w:t></w:r></w:p></w:txbxContent></wps:txbx>' +
  '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/></wps:wsp></wp:inline></w:drawing>';

function addFolio(zip: JSZip) {
  zip.file('word/footer1.xml', '<w:ftr xmlns:w="' + ns + '"><w:p><w:fldSimple w:instr=" PAGE ">' +
    '<w:r><w:t>12</w:t></w:r></w:fldSimple></w:p></w:ftr>', { date: FIXED_ZIP_DATE });
  zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="r1" Type="' + rel + '/footer" Target="footer1.xml"/>' +
    '<Relationship Id="r2" Type="' + rel + '/footnotes" Target="footnotes.xml"/></Relationships>', { date: FIXED_ZIP_DATE });
}

async function manuscript(structured: boolean) {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const ref = structured ? '<w:footnoteReference w:id="2"/>' : '';
  const table = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hücre</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const paragraph = (text: string, suffix = '') =>
    '<w:p><w:pPr><w:pStyle w:val="WordBody"/></w:pPr><w:r><w:t>' + text + '</w:t>' + suffix + '</w:r></w:p>';
  const footer = '<w:sectPr><w:footerReference w:type="default" r:id="r1"/></w:sectPr>';
  zip.file('word/document.xml', '<w:document xmlns:w="' + ns + '" xmlns:r="' + rel +
    '" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' +
    paragraph('Başlangıç', ref) + (structured ? '<w:p/>' + table : '') +
    paragraph('İkinci paragraf.', structured ? box : '') + (structured ? footer : '') +
    '</w:body></w:document>', { date: FIXED_ZIP_DATE });
  if (structured) addFolio(zip);
  if (structured) zip.file('word/footnotes.xml', '<w:footnotes xmlns:w="' + ns + '"><w:footnote w:id="2">' +
    '<w:p><w:r><w:footnoteRef/><w:t>Dipnot.</w:t></w:r></w:p></w:footnote></w:footnotes>', { date: FIXED_ZIP_DATE });
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function syntheticTemplate(withImage: boolean) {
  const bytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  if (!withImage) return bytes;
  const doc = await JSZip.loadAsync(bytes);
  const spread = 'Spreads/Spread_u101.xml';
  const frame = '<Rectangle Self="rect_synthetic" ContentType="GraphicType" ItemLayer="u_layer_main" ' +
    'GeometricBounds="220 56 760 540" ItemTransform="1 0 0 1 0 0">' +
    '<Image Self="img"><Link Self="lnk" LinkResourceURI="file:/synthetic/image.png"/></Image></Rectangle>';
  doc.file(spread, (await doc.file(spread)!.async('string')).replace('</Spread>', frame + '</Spread>'), { date: FIXED_ZIP_DATE });
  return doc.generateAsync({ type: 'nodebuffer' });
}

async function seedFixture(t: test.TestContext, withImage = false) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-word-styles-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'Style fixture', publicationTitle: 'Fixture' });
  const { file } = await repo.ingestBuffer(projectId, 'layout.idml', await syntheticTemplate(withImage), false);
  const layout = { layoutFileId: file.fileId, layoutSha256: file.sha256 };
  const report = repo.getIdmlReport(file.fileId)!;
  const target = styleRef(report, report.styles.find(style => style.name === 'Govde_Metin')!);
  async function bind(structured: boolean) {
    const { file: docx } = await repo.ingestBuffer(projectId, structured ? 'new.docx' : 'old.docx', await manuscript(structured), false);
    const source = { fileId: docx.fileId, sourceSha256: docx.sha256 };
    const { plan } = buildIssueDraft(repo, {
      kind: 'create_issue', projectId, issueTitle: 'Synthetic', issueNumber: structured ? '2' : '1',
      targetPageBudget: 16, manuscripts: [{ ...source, section: 'Section' }],
    });
    repo.saveIssuePlan(plan);
    const selected = { projectId, planId: plan.planId, expectedVersion: 1, ...layout };
    const bound = prepareBindings(repo, {
      ...selected, assignments: [{ ...source, storyRef: storyRef(report, 'u201') }],
    }, true);
    repo.saveIssuePlan(bound.plan);
    const article = repo.getArticle(bound.plan.articles[0]!.articleId)!;
    const keys = new Set(article.segments.filter(s => !['footnote', 'table'].includes(s.role)).map(paragraphRef));
    const styles = [...keys].map(sourceRef => ({ sourceRef, paragraphRef: target }));
    return { selected: { ...selected, expectedVersion: bound.plan.version }, styles, article, plan: bound.plan };
  }
  const previous = await bind(false);
  const current = await bind(true);
  const start = async (reader: ProjectRepository, options: Record<string, unknown>) => {
    const { planId, expectedVersion } = current.selected;
    const recipe = Recipe.parse({
      requestKey: randomUUID(), layout, source: { projectId, planId, kind: 'existing', expectedVersion },
      nativeWordStructures: true, ...options,
    });
    const { runRef } = await saveRecipe(root, reader, recipe, { mode: 'explicit-unfenced', reason: 'unit-test' });
    return { projectId, runRef };
  };
  return { root, repo, report, layout, current, previous, start };
}

async function applyHistoricalComposition(fixture: Awaited<ReturnType<typeof seedFixture>>) {
  const { root, repo, previous } = fixture;
  const requestKey = randomUUID();
  const draft = { ...previous.selected, styles: previous.styles };
  const { digest } = await prepareComposition(repo, draft, requestKey);
  const action = { ...draft, digest, kind: 'compose_idml' as const };
  const { requestId } = await enqueueProposal(root, {
    version: 1, created: Date.now(), requestKey, before: proposalBaseline(repo, action), action,
  }, { mode: 'explicit-unfenced', reason: 'unit-test' });
  await releaseLeasedTestProjectRepository(repo);
  const receipt = await executeStandaloneAutoDraft(root, requestId, auto);
  assert.equal(receipt?.state, 'applied');
  const reader = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await reader.ensureInitialized();
  return { reader, requestId };
}

type WordBlocks = Awaited<ReturnType<typeof projectNativeWordStructures>>;

function assertMappedParagraphs(blocks: WordBlocks, mapped: WordBlocks) {
  assert.deepEqual(mapped, blocks.map(block => block.styleName ? { ...block, styleName: 'Govde_Metin' } : block));
  assert.deepEqual(mapped.map(block => block.styleName), ['Govde_Metin', undefined, undefined, 'Govde_Metin']);
  assert.deepEqual(mapped[0]!.footnotes!.map(note => note.text), ['Dipnot.']);
  assert.deepEqual(mapped[2]!.rows, [['Hücre']]);
  assert.equal(mapped[3]!.text, 'İkinci paragraf.');
  assert.deepEqual(mapped[3]!.textBoxes![0]!.paragraphs, ['Kutu']);
  assert.equal(blocks[0]!.styleName, 'WordBody');
}

test('a verified independent style profile or history drives the same native paragraph targets across notes, blanks and tables', async t => {
  const fixture = await seedFixture(t);
  const { root, current, start } = fixture;
  const { reader, requestId } = await applyHistoricalComposition(fixture);
  const plan = reader.getIssuePlan(current.plan.planId)!;
  const history = [requestId];
  const result = await styleConsensus(root, reader, current.selected, history);
  assert.deepEqual(result.unresolved, []);
  assert.ok(result.profile);
  const bytes = reader.getFileBuffer(current.article.sourceFileId)!;
  const artifact = await compileArticleForComposition({ article: current.article, sourceDocxBytes: bytes });
  const blocks = await projectNativeWordStructures(bytes, artifact, { templateTypography: true });
  for (const options of [{ styleProfile: result.profile }, { styleHistory: history }]) {
    const selection = await start(reader, options);
    const step = await nextRunStep(root, reader, selection, auto);
    assert.equal(step.view.reason, 'native-stage-ready', JSON.stringify(step.view));
    assert.equal(step.view.readyForNativeStage, true);
    assert.equal(step.view.stage, 'native_compose');
    assert.equal(step.view.publicationApproved, false);
    assert.equal(step.view.nativeLayoutVerified, false);
    assert.equal(step.view.styleProfileDigest, result.profile.digest);
    const inspection = await inspectNativeStages(root, reader, selection);
    assert.equal(step.view.expectedDigest, inspection.expectedDigest);
    const bound = await resolveNativeWordLayout(root, reader, selection, plan);
    assert.ok(bound);
    const resolve = (source: typeof blocks) => resolveNativeWordStyles(
      { root, repo: reader, selection, plan }, current.article.articleId, source, bound,
    );
    const mapped = resolve(blocks);
    assertMappedParagraphs(blocks, mapped);
    assert.throws(() => resolve([...blocks].reverse()), /STYLE_REVIEW_REQUIRED/);
  }
  const stale = await start(reader, { styleProfile: { ...result.profile, digest: '0'.repeat(64) } });
  assert.equal((await nextRunStep(root, reader, stale, auto)).view.reason, 'review-style-profile');
  await assert.rejects(inspectNativeStages(root, reader, stale), /STYLE_REVIEW_REQUIRED/);
});

test('native runs stop for unknown Word styles and only accept exact, unique, used paragraph references', async t => {
  const { root, repo, current, start, report } = await seedFixture(t);
  const missing = await start(repo, {});
  const blocked = await nextRunStep(root, repo, missing, auto);
  assert.equal(blocked.view.reason, 'review-style-conflicts', JSON.stringify(blocked.view));
  assert.equal(blocked.view.next, 'inspect_manuscript_styles');
  assert.equal(blocked.view.readyForNativeStage, undefined);
  const styles = current.styles;
  const valid = await start(repo, { overrides: { styles } });
  assert.equal((await nextRunStep(root, repo, valid, auto)).view.stage, 'native_compose');
  const character = styleRef(report, report.styles.find(style => style.kind === 'character')!);
  for (const overrides of [
    { styles: [...styles, styles[0]] },
    { styles: [...styles, { ...styles[0], sourceRef: '9'.repeat(64) }] },
    { styles: styles.map(row => ({ ...row, paragraphRef: character })) },
    { emphasis: { bold: character } },
  ]) {
    const invalid = await start(repo, { overrides });
    await assert.rejects(inspectNativeStages(root, repo, invalid), /STYLE_REVIEW_REQUIRED/);
  }
  const original = report.styles.find(style => style.name === 'Govde_Metin')!;
  report.styles.push({ ...original, styleId: original.styleId + '-duplicate' });
  await assert.rejects(inspectNativeStages(root, repo, valid), /STYLE_REVIEW_REQUIRED/);
  report.styles.pop();
  report.textFrames[0]!.isVisible = false;
  await assert.rejects(inspectNativeStages(root, repo, valid), /NATIVE_STORY_TARGET_INVALID/);
  await releaseLeasedTestProjectRepository(repo);
});

test('only confirmed, unique image assignments for the selected manuscript can clear a template link', async t => {
  const { root, repo, report, current, start } = await seedFixture(t, true);
  const { projectId, planId } = current.selected;
  const { file } = await repo.ingestBuffer(projectId, 'image.png', Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'), false);
  const [frameRef] = imageTargets(report).keys();
  assert.ok(frameRef);
  const withoutImage = await start(repo, { overrides: { styles: current.styles } });
  await assert.rejects(inspectNativeStages(root, repo, withoutImage), /UNEXPLAINED_IMAGE_LEFTOVERS/);
  const prepared = prepareImagePlan(repo, {
    ...current.selected, remove: [],
    assignments: [{ position: 1, frameRef, fileId: file.fileId, sourceSha256: file.sha256, fit: 'contain' }],
  });
  repo.saveIssuePlan(prepared.plan);
  await assert.rejects(inspectNativeStages(root, repo, withoutImage), /NATIVE_WORD_LAYOUT_BINDING_REQUIRED/);
  const plan = repo.getIssuePlan(planId)!;
  const image = plan.plannedImages![0]!;
  const selection = await start(repo, {
    source: { kind: 'existing', projectId, planId, expectedVersion: plan.version },
    overrides: { styles: current.styles },
  });
  const inspect = () => inspectNativeStages(root, repo, selection);
  assert.equal((await inspect()).nextNativeStage, 'native_compose');
  for (const invalid of [
    [image, image], [{ ...image, manuscriptSha256: '1'.repeat(64) }],
    [{ ...image, storyId: 'uc29' }], [{ ...image, layoutSha256: '2'.repeat(64) }],
  ]) {
    plan.plannedImages = invalid;
    await assert.rejects(inspect(), /NATIVE_WORD_LAYOUT_IMAGE_BINDING_REQUIRED/);
  }
  await releaseLeasedTestProjectRepository(repo);
});
