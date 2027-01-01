// node --import tsx tools/native-inspector/synthetic-issue-acceptance.ts [--multi] [--native]
// No arguments prepares a fresh synthetic issue. Only --native permits host dispatch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { z } from 'zod';
import { buildSampleSourceProofPdfBuffer, buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../../packages/fixtures/src/index.ts';
import { DEFAULT_WORKSPACE_ROOT, verifyAndHashRegularFile } from '../../packages/native-bridge/src/appleevent-runner.ts';
import { buildScrubbedChildEnv } from '../../packages/native-bridge/src/child-env.ts';
import { hasAuthenticatedPopplerBrand, inspectExportedPdfFile } from '../../packages/native-bridge/src/r05/pdf-inspector.ts';
import { isDirectEntrypoint } from '../../src/server/direct-entrypoint.ts';
import { NativeStageRecordSchema, type NativeStageRecord } from '../../src/server/production/neon106/native-run-stages.ts';
import { NativeDraftManifestSchema } from '../../src/server/production/native-draft-delivery.ts';
import { RunSelection } from '../../src/server/production/run.ts';
import { publicationInputs } from './synthetic-publication.ts';
import type { DoctorReport } from '../setup-cli.ts';

const stages = ['native_compose', 'native_reflow', 'native_image_qc', 'native_toc_convergence', 'native_proof_render'] as const;
const dated = { createFolders: false, date: new Date('2020-01-01T00:00:00Z') };
const log = (value: object) => console.log(JSON.stringify(value));
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function manuscript() {
  const doc = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const box = '<w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/>' +
    '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
    '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
    '<wps:txbx><w:txbxContent><w:p><w:r><w:t>Kutu</w:t></w:r></w:p></w:txbxContent></wps:txbx>' +
    '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/></wps:wsp></wp:inline></w:drawing>';
  doc.file('word/document.xml', '<w:document xmlns:w="' + ns + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>Kutu başlığı</w:t>' + box + '</w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Kalın</w:t></w:r><w:r><w:t xml:space="preserve"> ve </w:t></w:r>' +
    '<w:r><w:rPr><w:i/></w:rPr><w:t>italik</w:t><w:endnoteReference w:id="2"/></w:r></w:p>' +
    '<w:p><w:r><w:t>Yeni</w:t><w:endnoteReference w:id="3"/><w:t xml:space="preserve">  </w:t></w:r><w:hyperlink r:id="rId3"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>kaynak</w:t></w:r></w:hyperlink></w:p>' +
    '<w:p><w:fldSimple w:instr="DATE" w:fldLock="true"><w:r><w:t>Ocak</w:t></w:r></w:fldSimple></w:p><w:p><w:r><w:t>Önce</w:t><w:footnoteReference w:id="2"/><w:t>sonra</w:t></w:r><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath></w:p>' +
    '<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Başlık</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Hücre</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>İç tablo</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '<w:p><w:r><w:t>Alt satır</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>' +
    '<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>Deniz</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>', dated);
  doc.file('word/footnotes.xml', '<w:footnotes xmlns:w="' + ns + '"><w:footnote w:id="2">' +
    '<w:p><w:r><w:footnoteRef/><w:t>Dipnot.</w:t></w:r><w:fldSimple w:instr="HYPERLINK &quot;https://example.org/note&quot;"><w:r><w:t>W</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>eb</w:t></w:r></w:fldSimple></w:p></w:footnote></w:footnotes>', dated);
  doc.file('word/settings.xml','<w:settings xmlns:w="'+ns+'"><w:endnotePr><w:numStart w:val="7"/></w:endnotePr></w:settings>', dated);
  doc.file('word/endnotes.xml', '<w:endnotes xmlns:w="' + ns + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:endnote w:id="2">' +
    '<w:p><w:r><w:endnoteRef/><w:t>Sonnot.</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>İkinci paragraf.</w:t></w:r></w:p></w:endnote>' +
    '<w:endnote w:id="3"><w:p><w:r><w:endnoteRef/></w:r><w:hyperlink r:id="rId4"><w:r><w:t>Ek bilgi.</w:t></w:r></w:hyperlink></w:p></w:endnote></w:endnotes>', dated);
  const relationships = [['_rels/.rels', 'officeDocument', 'word/document.xml'], ['word/_rels/document.xml.rels', 'footnotes', 'footnotes.xml']];
  for (const [name, kind, target] of relationships) {
    doc.file(name, '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + kind + '" Target="' + target + '"/></Relationships>', dated);
  }
  doc.file('word/_rels/endnotes.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/note" TargetMode="External"/></Relationships>',dated);
  const rels='word/_rels/document.xml.rels';
  doc.file(rels,(await doc.file(rels)!.async('string')).replace('</Relationships>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/article" TargetMode="External"/></Relationships>'),dated);
  const types = '[Content_Types].xml';
  doc.file(types, (await doc.file(types)!.async('string')).replace('</Types>',
    '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' +
    '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>'), dated);
  return doc.generateAsync({ type: 'nodebuffer' });
}

function geometry(corners: string[]) {
  const points = corners.map(p => '<PathPointType Anchor="' + p + '" LeftDirection="' + p + '" RightDirection="' + p + '"/>');
  return '<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>' + points.join('') +
    '</PathPointArray></GeometryPathType></PathGeometry></Properties>';
}

async function template() {
  const doc = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('turkish-multipage-base'));
  // The unnumbered reference needs a body comparable to the expanded
  // manuscript. Keep the normal length-based matching policy in effect.
  const story = 'Stories/Story_u201.xml';
  const xml = await doc.file(story)!.async('string');
  doc.file(story, xml.replace('Gövde metni yer tutucusu.',
    'Önceki yazının gövde metni, tablo açıklaması ve iki kaynak notu için örnek içerik.'), dated);
  const spread = 'Spreads/Spread_u101.xml';
  const first = await doc.file(spread)!.async('string');
  const rectangle = '<Rectangle Self="u301" Name="Synthetic chart" ContentType="GraphicType" Visible="true" Locked="false" ' +
    'ItemLayer="u_layer_main" StrokeWeight="0" GeometricBounds="656 56 752 200" ItemTransform="1 0 0 1 0 0">' +
    geometry(['56 656', '200 656', '200 752', '56 752']) + '</Rectangle>';
  doc.file(spread, first.replace('<TextFramePreference', geometry(['56 56', '540 56', '540 620', '56 620']) + '<TextFramePreference')
    .replace('56 56 785.89 539.28', '56 56 620 540').replace('</Spread>', rectangle + '</Spread>'), dated);
  const map = await doc.file('designmap.xml')!.async('string');
  doc.file('designmap.xml', map.replace('<idPkg:Story ', '<idPkg:Spread src="Spreads/Spread_u102.xml"/><idPkg:Story '), dated);
  doc.file('Spreads/Spread_u102.xml', first.replace(/<TextFrame [\s\S]*?<\/TextFrame>/, '').replace('Self="u101"', 'Self="u102"')
    .replace('Self="p1" Name="1"', 'Self="p2" Name="2"'), dated);
  return doc.generateAsync({ type: 'nodebuffer' });
}

function pngChunk(kind: string, bytes: Buffer) {
  const chunk = Buffer.alloc(bytes.length + 12);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(kind, 4, 'ascii');
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// 720 × 480 RGB chart in a 144 × 96 pt frame, 360 PPI at the expected placement.
function chart() {
  const width = 720, height = 480, stride = width * 3 + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const bars = [0x16486b, 0x146851, 0xf5c052, 0xe46345, 0x602965, 0x162b49];
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = (x - 360) ** 2 + (y - 240) ** 2 < 95 ** 2 ? 0xf9faf4 : bars[Math.floor(x / 120)];
      pixels.writeUIntBE(color, y * stride + 1 + x * 3, 3);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
}

function fixedInput() {
  // Repair stale byte offsets in the repository's one-page synthetic input without changing stream bytes.
  let pdf = buildSampleSourceProofPdfBuffer().toString('latin1');
  const length = pdf.indexOf('endstream') - pdf.indexOf('stream\n') - 7;
  pdf = pdf.replace(/\/Length \d+/, '/Length ' + length);
  let object = 0;
  pdf = pdf.replace(/\d{10} 00000 n/g, () => String(pdf.indexOf(String(++object) + ' 0 obj')).padStart(10, '0') + ' 00000 n');
  assert.equal(object, 5);
  return Buffer.from(pdf.replace(/startxref\n\d+/, 'startxref\n' + pdf.indexOf('xref')), 'latin1');
}

async function createWorkspace() {
  const cwd = await realpath(DEFAULT_WORKSPACE_ROOT);
  // Simulate an installed client's independent private data and inbox roots.
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'fw-synthetic-issue-'));
  const info = await lstat(root);
  assert(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
  const home = path.join(root, 'home'), data = path.join(root, 'data'), inbox = path.join(root, 'inbox');
  const recovery = path.join(root, 'recovery');
  for (const dir of [home, data, inbox, recovery]) await mkdir(dir, { mode: 0o700 });
  return { cwd, root, home, data, inbox, recovery };
}

async function session(native: boolean, multi: boolean) {
  const { cwd, root, home, data, inbox, recovery } = await createWorkspace();
  log({ root, native, node: process.version });
  const env = { ...buildScrubbedChildEnv(['PATH', 'LANG']), HOME: home, FOLIOWEAVE_DATA_DIR: data,
    FOLIOWEAVE_INBOX_DIR: inbox, FOLIOWEAVE_LOCAL_MODE: 'auto' };
  const save = (name: string, value: unknown) => writeFile(path.join(root, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  function invoke(script: string, args: string[], input?: object, offline = false) {
    // Restrict extraction to the fresh run without changing the native host lock namespace.
    const childEnv = offline ? { ...env, TMPDIR: recovery } : env;
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'tools/' + script + '.ts', ...args],
      { cwd, env: childEnv, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (result.error) throw result.error;
    assert(result.stdout, result.stderr);
    assert.notEqual(result.status, null, result.stderr);
    return { exit: result.status, reply: JSON.parse(result.stdout) };
  }
  let index = 0;
  async function cli(command: string, input: object = {}) {
    const restore = command === 'issue restore';
    const { exit, reply } = invoke('folioweave', [...command.split(' '), '-'], input, restore || command === 'issue package-draft');
    const name = String(++index).padStart(2, '0') + '-' + command.replaceAll(' ', '-') + '.json';
    await save(name, { input, exit, reply });
    const diagnostic = name + ' ' + JSON.stringify(reply);
    assert.equal(exit, 0, diagnostic);
    if (!restore) assert.equal(reply.ok, true, diagnostic);
    return restore ? reply : reply.data;
  }
  return { home, data, inbox, recovery, native, multi, save, invoke, cli };
}
type Session = Awaited<ReturnType<typeof session>>;

async function setup(s: Session) {
  const { exit, reply } = s.invoke('setup-cli', ['setup', '--node', process.execPath, '--client', 'none', '--home', s.home,
    '--data-dir', s.data, '--inbox', s.inbox, '--mode', 'auto', '--skip-build', '--json']);
  const doctor: DoctorReport = reply.doctor;
  assert(doctor, reply.error);
  const report = { exit, ok: doctor.ok, issues: doctor.issues.map(i => i.id), workspace: doctor.workspace,
    poppler: doctor.poppler.ok, node: doctor.node.currentSupported, installation: doctor.indesign.selectedDefault };
  await s.save('setup.json', report);
  log({ setup: report });
  assert.equal(reply.configuredClients.length, 0);
  assert.equal(exit, doctor.ok ? 0 : 1);
  assert(report.workspace.ok);
  assert(report.workspace.authorityExists);
  assert(report.workspace.approvalKeyExists);
  assert(report.node);
  assert(report.poppler);
  if (s.native) assert(doctor.indesign.ok);
  // This path runs TypeScript directly. Bun and the packaged runtime are reported separately.
  const relevant = doctor.issues.filter(i => i.id !== 'runtime-build-missing' && i.id !== 'bun-version-mismatch');
  assert(!relevant.some(i => i.severity === 'error'), JSON.stringify(relevant));
  return report;
}

async function inputs(s: Session) {
  const files = { 'structured.docx': await manuscript(), 'template.idml': await template(), 'chart.png': chart(), 'reserved.pdf': fixedInput() };
  if (s.multi) Object.assign(files, await publicationInputs(files['structured.docx'], files['template.idml']));
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(s.inbox, name), bytes, { flag: 'wx', mode: 0o400 });
  const hashes = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)]));
  await s.save('sources.json', hashes);
  const pdf = await inspectExportedPdfFile(path.join(s.inbox, 'reserved.pdf'));
  assert(hasAuthenticatedPopplerBrand(pdf) && pdf.pageCount === 1);
  return hashes;
}
type Hashes = Record<string, string>;

async function importSources({ cli, multi }: Session, hashes: Hashes) {
  const created = await cli('project create', { requestKey: randomUUID(), name: 'Synthetic CLI', publicationTitle: 'Synthetic' });
  assert.equal(created.state, 'applied');
  const projectId = created.projectId;
  const inventory = await cli('inbox preview');
  assert.equal(inventory.total, Object.keys(hashes).length);
  const inboxReferences = z.array(z.object({ reference: z.string() })).parse(inventory.items).map(i => i.reference);
  const imported = await cli('inbox import', { projectId, requestKey: randomUUID(), snapshot: inventory.snapshot, references: inboxReferences });
  assert.equal(imported.state, 'applied');
  const overview = await cli('project show', { projectId });
  const files = z.array(z.object({ kind: z.string(), fileId: z.string(), sha256: z.string() })).parse(overview.files);
  function source(kind: string, name: string) {
    const file = files.find(f => f.kind === kind && f.sha256 === hashes[name]);
    assert(file && file.sha256 === hashes[name], name);
    return { fileId: file.fileId, sourceSha256: file.sha256 };
  }
  const layoutFile = source('idml', 'template.idml');
  const layout = { layoutFileId: layoutFile.fileId, layoutSha256: layoutFile.sourceSha256 };
  const page = multi ? 4 : 2;
  const references = multi ? ['opening.idml', 'previous.idml', 'template.idml'].map(name => source('idml', name)) : undefined;
  if (references) await verifyProfile(cli, projectId, references);
  const words = (multi ? ['structured.docx', 'second.docx'] : ['structured.docx']).map(name => source('docx', name));
  const policy = { scenario: 'compact', reservedPages: multi ? [3, 4] : [2], fixedPageAssets: [{ page, role: 'advertisement', ...source('pdf', 'reserved.pdf') }] };
  return { projectId, words, references, image: source('image', 'chart.png'),
    recipe: { layout, policy, nativeWordStructures: true, allowDraftFontWarnings: true } };
}
async function verifyProfile(cli: Session['cli'], projectId: string, references: { sourceSha256: string }[]) {
  const design = await cli('publication design', { projectId });
  const scope = { projectId, eraId: design.eraId, expectedVersion: design.stateVersion };
  const profile = await cli('publication profile', scope);
  const observed = z.array(z.object({ sha256: z.string() })).parse(profile.sourceDigests);
  assert.deepEqual(observed.map(s => s.sha256).sort(), references.map(r => r.sourceSha256).sort());
  assert.equal(profile.evidence, 'approximate-structural-idml');
  const exported = await cli('publication export', { ...scope, expectedDigest: profile.expectedDigest });
  const imported = await cli('publication import', { ...scope, bundleSha256: exported.bundleSha256 });
  assert.match(imported.draftSha256, /^[a-f0-9]{64}$/);
  assert.equal((await cli('publication profile', scope)).expectedDigest, profile.expectedDigest);
}

type Imported = Awaited<ReturnType<typeof importSources>>;

async function bindStory({ cli }: Session, { projectId, words, references, recipe }: Imported) {
  const source = { kind: 'new', projectId, issueTitle: 'Eligibility', issueNumber: '97', targetPageBudget: 16,
    manuscripts: words.map(word => ({ ...word, section: 'Articles' })) };
  const selected = references ? { ...recipe, layout: undefined, references } : recipe;
  const start = await cli('issue produce', { recipe: { ...selected, source, requestKey: randomUUID() }, allowedStages: ['create_issue'], maxProposals: 1 });
  assert.equal(start.view?.stage, 'bind_stories', JSON.stringify(start));
  const plan = { projectId, planId: start.view.planId, expectedVersion: start.view.expectedVersion };
  const targets = await cli('templates inspect', { ...plan, ...recipe.layout, view: 'stories' });
  assert.equal(targets.total, words.length);
  const bound = await cli('issue auto', { ...RunSelection.parse(start.resume), allowedStages: ['bind_stories'], maxProposals: 1 });
  assert(bound.proposed === 1 && bound.view?.expectedVersion === plan.expectedVersion + 1, JSON.stringify(bound));
  return { ...plan, expectedVersion: bound.view.expectedVersion };
}

type Plan = Awaited<ReturnType<typeof bindStory>>;
type Selection = z.infer<typeof RunSelection>;

async function planImage(s: Session, plan: Plan, { recipe, image }: Imported) {
  const scope = { ...plan, ...recipe.layout };
  const asset = { position: 1, ...image };
  const frames = await s.cli('images frames', { ...scope, ...asset });
  assert.equal(frames.total, 1);
  const [frame] = frames.items;
  assert.equal(frame.page, 1);
  assert(frame.emptyFrame);
  assert(!frame.sharedPage);
  assert.equal(frame.estimatedPpi, 360);
  assert.equal(frame.emptyPercent, 0);
  const images = { sources: [{ ...asset, frameRef: frame.frameRef }], minimumPpi: 300, maximumEmptyPercent: 0 };
  const match = await s.cli('images match', { ...scope, ...images });
  assert.equal(match.unmatched, 0);
  assert.equal(match.items[0].match?.frameRef, frame.frameRef);
  assert(match.expectedDigest);
  const planned = await s.cli('issue produce', { recipe: { ...recipe, requestKey: randomUUID(), images, source: { kind: 'existing', ...plan } },
    allowedStages: ['plan_images'], maxProposals: 1 });
  assert.equal(planned.proposed, 1, JSON.stringify(planned));
  const selection = RunSelection.parse(planned.resume);
  await s.save('selection.json', selection);
  const saved = await s.cli('issue image-plan', { ...scope, expectedVersion: plan.expectedVersion + 1, view: 'assignments' });
  assert.equal(saved.total, 1);
  const [row] = saved.items;
  assert.equal(row.frameRef, frame.frameRef);
  assert.equal(row.position, asset.position);
  assert.equal(row.fit, 'contain');
  assert(!row.needsReview);
  assert.equal(row.fileId, image.fileId);
  assert.equal(row.sourceSha256, image.sourceSha256);
  assert.equal(saved.placementVerified, false);
  return { selection, frame };
}

async function verifyReady({ cli }: Session, selection: Selection) {
  const next = await cli('issue continue', selection);
  const before = await cli('issue native-stages', selection);
  assert(next.automaticLocal, JSON.stringify(next));
  assert(next.readyForNativeStage, JSON.stringify(next));
  assert.equal(next.stage, stages[0]);
  assert(next.expectedDigest);
  assert.equal(before.nextNativeStage, next.stage);
  assert.equal(before.expectedDigest, next.expectedDigest);
  assert.equal(before.nativeLayoutVerified, false);
  return next.stage;
}

async function prepare(s: Session, hashes: Hashes) {
  const imported = await importSources(s, hashes);
  const plan = await bindStory(s, imported);
  const { selection, frame } = await planImage(s, plan, imported);
  const next = await verifyReady(s, selection);
  log({ selection, next, estimatedPpi: frame.estimatedPpi, placementVerified: false });
  return { selection, frameRef: String(frame.frameRef) };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

async function verifyFiles(folder: string, expected: Hashes) {
  for (const [name, expectedHash] of Object.entries(expected)) {
    const file = path.join(folder, name);
    assert.equal(path.dirname(file), folder);
    const actual = await verifyAndHashRegularFile(file);
    assert.equal(actual.sha256, expectedHash, file);
  }
}

async function receipt(dir: string, name: string, documentId: string, operation: string) {
  const file = path.join(dir, name + '-result.json');
  await verifyAndHashRegularFile(file);
  const row = JSON.parse(await readFile(file, 'utf8'));
  assert(row.ok && row.operation === operation && String(row.documentId) === documentId, name);
  return row;
}

type DocumentIds = { original: string; reopened: string };

async function verifyPlacement(dir: string, frameRef: string, hashes: Hashes, { original, reopened }: DocumentIds) {
  const multi = Boolean(hashes['second.docx']);
  const adPage = multi ? 4 : 2;
  const png = hashes['chart.png'], pdf = hashes['reserved.pdf'];
  const links = path.join(dir, 'Links');
  const chartName = 'fw-' + png + '.png';
  await verifyFiles(links, { [chartName]: png, ['fw-fixed-' + pdf + '.pdf']: pdf });
  for (const [id, applied] of [[original, true], [reopened, false]] as const) {
    const image = await receipt(dir, applied ? '02b-place-images' : '06b-check-images', id, 'issue-images');
    assert.equal(image.applied, applied);
    assert.equal(image.frames.length, 1);
    const [frame] = image.frames;
    assert.equal(frame.frameRef, frameRef);
    assert.equal(frame.sha256, png);
    assert.equal(frame.pageIndex, 0);
    assert(frame.measuredEffectivePpi >= 300);
    assert.equal(frame.linkedFilePath, path.join(links, chartName));
    const fixed = await receipt(dir, applied ? 'place-fixed-pages' : 'verify-fixed-pages', id, 'fixed-page-assets');
    assert.equal(fixed.physicalPages, adPage + 1);
    assert.deepEqual(fixed.pages, [adPage]);
    assert.deepEqual(fixed.sourceSha256s, [pdf]);
  }
  const stories = await receipt(dir, 'verify-reopened-article-stories', reopened, 'verify-reopened-article-stories');
  assert.equal(stories.verified, multi ? 2 : 1);
}

async function verifyProof(dir: string, result: NativeStageRecord, pageCount: number) {
  assert(result.reopenVerified);
  assert.equal(result.pageCount, pageCount);
  assert.equal(result.proofPages?.length, pageCount);
  const { derivativeInddPath: indd, derivativeInddSha256: inddSha, pdfProofPath: pdf, pdfProofSha256: pdfSha } = result;
  assert(indd);
  assert(inddSha);
  assert(pdf);
  assert(pdfSha);
  assert.equal(path.dirname(indd), dir);
  assert.equal(path.dirname(pdf), dir);
  assert(indd.endsWith('.indd'));
  assert(pdf.endsWith('.pdf'));
  assert(path.basename(pdf).startsWith('proof-'));
  await verifyFiles(dir, { [path.basename(indd)]: inddSha, [path.basename(pdf)]: pdfSha });
  const inspected = await inspectExportedPdfFile(pdf);
  assert(hasAuthenticatedPopplerBrand(inspected));
  assert.equal(inspected.pageCount, pageCount);
  const pages = path.join(dir, path.basename(pdf, '.pdf').replace(/^proof-/, 'proof-pages-'));
  const [one] = result.proofPages;
  for (const [index, page] of result.proofPages.entries()) {
    assert.equal(page.pageNumber, index + 1);
    await verifyFiles(pages, { ['page-' + String(index + 1).padStart(3, '0') + '.png']: page.pngSha256 });
  }
  return { indd, inddSha, pdf, pdfSha, reopened: true, pages: result.pageCount, fonts: result.pdfFontSummary,
    firstPage: path.join(pages, 'page-001.png'), firstPageSha: one.pngSha256 };
}

type Proof = Awaited<ReturnType<typeof verifyProof>>;

async function verifyRecovery(root: string, proof: Proof, runRef: string, hashes: Hashes) {
  const file = path.join(root, 'manifest.json');
  await verifyAndHashRegularFile(file);
  const manifest = NativeDraftManifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  assert.equal(manifest.runRef, runRef);
  assert.equal(manifest.indd.name, path.basename(proof.indd));
  assert.equal(manifest.pdf.name, path.basename(proof.pdf));
  assert.equal(manifest.indd.sha256, proof.inddSha);
  assert.equal(manifest.pdf.sha256, proof.pdfSha);
  await verifyFiles(root, { [manifest.indd.name]: proof.inddSha, [manifest.pdf.name]: proof.pdfSha });
  const png = hashes['chart.png'], pdf = hashes['reserved.pdf'];
  const links = { ['fw-' + png + '.png']: png, ['fw-fixed-' + pdf + '.pdf']: pdf };
  assert.equal(manifest.linkInventory.length, 2);
  await verifyFiles(path.join(root, 'Links'), links);
  for (const entry of manifest.linkInventory) {
    assert.equal(entry.sha256, links[path.basename(entry.name)]);
    const stat = await lstat(path.join(root, entry.name));
    assert.equal(Math.round(stat.mtimeMs), entry.mtimeMs);
    assert.equal(stat.size, entry.sizeBytes);
  }
}

async function packageAndRestore(s: Session, selection: Selection, proof: Proof, hashes: Hashes) {
  const expected = { ...selection, expectedPdfSha256: proof.pdfSha };
  const draft = await s.cli('issue draft', { ...expected, page: 1 });
  assert.equal(draft.validationStatus, 'native-app-verified');
  assert.equal(draft.indd.path, proof.indd);
  assert.equal(draft.indd.sha256, proof.inddSha);
  assert.equal(draft.pdf.path, proof.pdf);
  assert.equal(draft.pdf.sha256, proof.pdfSha);
  assert.equal(draft.page.path, proof.firstPage);
  assert.equal(draft.page.sha256, proof.firstPageSha);
  assert.equal(draft.page.pageNumber, 1);
  const packed = await s.cli('issue package-draft', { ...expected, expectedInddSha256: proof.inddSha });
  const digest = z.string().regex(/^[a-f0-9]{64}$/).parse(packed.sha256);
  const dir = path.dirname(proof.indd);
  const name = 'draft-' + digest + '.zip';
  assert.equal(packed.path, path.join(dir, name));
  await verifyFiles(dir, { [name]: digest });
  assert.match(packed.manifestSha256, /^[a-f0-9]{64}$/);
  const restored = await s.cli('issue restore', { path: packed.path, sha256: digest, manifestSha256: packed.manifestSha256 });
  assert.equal(restored.placementInventoryVerified, true);
  assert.equal(restored.sha256, digest);
  assert.equal(restored.restoreKind, 'archive-extraction-only');
  assert(restored.requiresNativeReopen);
  assert(!restored.projectRestoreCompleted);
  for (const item of [packed, restored]) {
    assert.equal(item.packageScope, 'native-stage-draft');
    assert.equal(item.validationStatus, 'inventory-verified');
    assert.equal(item.verifiedEntries, 5);
    assert.equal(item.datedLinks, 2);
    assert.equal(item.fontsIncluded, false);
    assert.equal(item.relocationVerified, false);
    assert.equal(item.printReady, false);
    assert.equal(item.publicationApproved, false);
  }
  assert.equal(path.dirname(restored.root), s.recovery);
  assert.equal(await realpath(restored.root), restored.root);
  await verifyRecovery(restored.root, proof, selection.runRef, hashes);
  return { packed, restored };
}

async function dispatchStages(s: Session, selection: Selection) {
  assert(s.native);
  const host = await s.cli('native status', { probe: true });
  assert(host.automaticLocal);
  assert(host.executionAuthorityProvisioned);
  assert(host.approvalKeyConfigured);
  assert(!host.probe.busy, 'Wait for the host to become idle before dispatch.');
  assert(!host.probe.openDocumentCount, 'Close documents before dispatch.');
  assert(!host.probe.modalState, 'Close dialogs before dispatch.');
  const records: NativeStageRecord[] = [];
  for (const stage of stages) {
    const outcome = await s.cli('issue auto', { ...selection, allowedStages: [stage], maxProposals: 1, allowLaunch: true });
    assert.equal(outcome.stage, stage, JSON.stringify(outcome));
    assert.equal(outcome.nativeRecord?.status, 'completed', JSON.stringify(outcome));
    const record = NativeStageRecordSchema.parse(outcome.nativeRecord);
    assert.equal(record.stage, stage);
    assert(record.documentId);
    assert.equal(outcome.publicationApproved, false);
    records.push(record);
    log({ stage, status: record.status, warnings: record.imageQc?.warnings });
  }
  return records;
}

async function runNative(s: Session, { selection, frameRef }: Prepared, hashes: Hashes) {
  const [compose, reflow, image, toc, proof] = await dispatchStages(s, selection);
  const articleCount = s.multi ? 2 : 1;
  assert.equal(compose.storyChecks?.length, articleCount);
  for (const check of compose.storyChecks) assert.equal(check.checkStatus, 'verified-active');
  assert.deepEqual(compose.oversetStoryIds, []);
  assert.equal(reflow.oversetAfter, false);
  assert.equal(reflow.rolledBack, false);
  assert(toc.tocConvergence?.converged);
  const index = await s.cli('issue toc', { ...selection, limit: 1 });
  assert.equal(index.measuredArticleCount, articleCount);
  assert.equal(index.articles[0].untrustedTitle, 'Kutu başlığı');
  assert.equal(index.articles[0].physicalPage, 1);
  assert.equal(index.articles[0].pageLabel, '1');
  assert.equal(index.convergence.tocContentVerified, s.multi);
  if (s.multi) {
    assert.equal(index.convergence.tocEntriesCount, articleCount);
    const second = await s.cli('issue toc', { ...selection, offset: 1, limit: 1 });
    assert.equal(second.articles[0].physicalPage, 2);
    assert.equal(second.articles[0].pageLabel, '2');
    assert.equal(second.articles[0].untrustedTitle, 'Kıyı boyunca');
  }
  const qc = image.imageQc;
  assert(qc);
  assert.equal(qc.totalImages, 2);
  assert.equal(qc.brokenLinks, 0);
  assert.equal(qc.outsideRootLinks, 0);
  assert.equal(qc.belowMinimumPpi, 0);
  assert(compose.documentId);
  assert(proof.documentId);
  assert.notEqual(compose.documentId, proof.documentId);
  const dir = path.join(s.data, '.local', 'artifacts', 'publishing', 'run-' + selection.runRef.slice(0, 16));
  await verifyPlacement(dir, frameRef, hashes, { original: compose.documentId, reopened: proof.documentId });
  const artifacts = await verifyProof(dir, proof, s.multi ? 5 : 3);
  const final = await s.cli('issue native-stages', selection);
  assert.equal(final.nextNativeStage, null);
  assert(final.nativeLayoutVerified);
  assert(!final.printReady);
  assert(!final.publicationApproved);
  const completed = z.array(z.object({ stage: z.string(), status: z.string() })).parse(final.stages);
  assert.deepEqual(completed.filter(r => r.status === 'completed').map(r => r.stage), stages);
  const delivery = await packageAndRestore(s, selection, artifacts, hashes);
  return { ...artifacts, imageQc: qc, stages, placementVerified: true, delivery };
}

async function main(args: string[]) {
  assert(new Set(args).size === args.length && args.every(arg => arg === '--multi' || arg === '--native'), 'Expected [--multi] [--native].');
  const s = await session(args.includes('--native'), args.includes('--multi'));
  const report = await setup(s);
  const hashes = await inputs(s);
  let result;
  try {
    const prepared = await prepare(s, hashes);
    await verifyFiles(s.inbox, hashes);
    const proof = s.native ? await runNative(s, prepared, hashes) : undefined;
    result = { ...prepared, setupOk: report.ok, setupIssues: report.issues, hashes, proof,
      validationStatus: proof ? 'native-app-verified' : 'prepared', nativeDispatched: s.native,
      publicationApproved: false, printReady: false };
  } finally {
    await verifyFiles(s.inbox, hashes);
  }
  await s.save('acceptance.json', { ...result, sourcesUnchanged: true });
  log({ ...result, sourcesUnchanged: true });
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) await main(process.argv.slice(2));
