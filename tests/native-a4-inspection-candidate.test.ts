import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const root = process.cwd();
const source = readFileSync(join(root, 'tools/native-inspector/a4-read-only-candidate/main.js'), 'utf8');
const manifest = JSON.parse(readFileSync(join(root, 'tools/native-inspector/a4-read-only-candidate/manifest.json'), 'utf8')) as Record<string, any>;

function collection(rows: object[]) {
  return { length: rows.length, item(index: number) { return rows[index]; } };
}

function setup(documents: object[], target = validTarget()) {
  const elements: Record<string, any> = Object.fromEntries(['target', 'report', 'inspect', 'status'].map((id) => [id, {
    value: id === 'target' ? JSON.stringify(target) : '', textContent: '', handlers: {} as Record<string, Function>,
    addEventListener(event: string, handler: Function) { this.handlers[event] = handler; },
  }]));
  let panels: Record<string, any> = {};
  const app = { documents: collection(documents) };
  const sandbox = {
    require(specifier: string) {
      if (specifier === 'indesign') return { app };
      if (specifier === 'uxp') return { entrypoints: { setup(config: any) { panels = config.panels; } }, host: { name: 'InDesign', version: '21.6.0.57' }, versions: { uxp: '8.0.0' } };
      throw new Error(`Unapproved module: ${specifier}`);
    },
    JSON, String, Number, Object, Array, Map, Date, Math, Set, RegExp, Error,
  };
  runInNewContext(source, sandbox, { timeout: 1000 });
  panels.a4InspectionPanel.create({ getElementById(id: string) { return elements[id]; } });
  return { elements, click() { elements.inspect.handlers.click(); } };
}

function validTarget() {
  return {
    projectId: 'project-synthetic', sourceArtifactId: 'source-synthetic', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'derivative-synthetic', derivativeSha256: 'b'.repeat(64),
    issuePlanId: 'plan-synthetic', issuePlanVersion: 1, requestId: 'request-synthetic',
    expectedPath: '/synthetic/fixture.indd', expectedNativeDocumentId: '27',
  };
}

function syntheticDocument(overrides: Record<string, unknown> = {}) {
  const story = { id: 3, index: 0, overflows: false, paragraphs: collection([{ appliedParagraphStyle: { id: 5, name: 'Paragraph prose must not leave the host' } }]), textStyleRanges: collection([{ appliedCharacterStyle: { id: 6, name: 'Character prose must not leave the host' } }]) };
  const frame = { id: 4, name: 'Unpublished editorial sentence on this frame', parentStory: story, geometricBounds: [10, 20, 100, 220], visible: true, previousTextFrame: null, nextTextFrame: null, overflows: false, overridden: false, appliedObjectStyle: { id: 8, name: 'Object prose must not leave the host' } };
  return {
    id: 27, fullName: '/synthetic/fixture.indd', filePath: '/synthetic/fixture.indd', saved: true, modified: false,
    spreads: collection([{ id: 1, index: 0, pages: collection([{ id: 2 }]) }]),
    pages: collection([{ id: 2, index: 0, name: 'Page prose must not leave the host', bounds: [0, 0, 792, 612], appliedMaster: { id: 19, name: 'Master prose must not leave the host' } }]),
    textFrames: collection([frame]), stories: collection([story]),
    paragraphStyles: collection([{ id: 5, name: 'Paragraph prose must not leave the host' }]), characterStyles: collection([{ id: 6, name: 'Character prose must not leave the host' }]), objectStyles: collection([{ id: 8, name: 'Object prose must not leave the host' }]),
    links: collection([{ id: 7, status: 'NORMAL', filePath: '/private/must-not-emit.jpg' }]),
    ...overrides,
  };
}

test('A4 panel is an InDesign-only panel with no network, filesystem, or broad permissions', () => {
  assert.deepEqual(manifest.host, { app: 'ID', minVersion: '18.5.0' });
  assert.deepEqual(manifest.entrypoints, [{ type: 'panel', id: 'a4InspectionPanel', label: { default: 'A4 Read-only Inspection' } }]);
  assert.equal('requiredPermissions' in manifest, false);
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|require\(['"](?:fs|node:fs|child_process|node:child_process|crypto|node:crypto)['"]\)|\beval\s*\(|\bFunction\s*\(/);
  assert.doesNotMatch(source, /\.save(?:\w*)?\s*\(|\.export(?:\w*)?\s*\(|\.place\s*\(|\.remove\s*\(|\.delete\s*\(/i);
});

test('one explicit click produces bounded identity-bound metadata without editorial text or local link paths', () => {
  const target = validTarget();
  const context = setup([syntheticDocument()], target);
  assert.equal(context.elements.report.value, '');
  context.click();
  const report = JSON.parse(context.elements.report.value);
  assert.equal(report.classification, 'native-host-reported-untrusted');
  assert.deepEqual(report.target, target);
  assert.deepEqual(report.document, {
    id: '27', fullName: target.expectedPath, filePath: target.expectedPath,
    saved: true, modified: false, pageCount: 1, spreadCount: 1, storyCount: 1,
  });
  assert.deepEqual(report.textFrames[0].bounds, [10, 20, 100, 220]);
  assert.equal(report.textFrames[0].storyId, '3');
  assert.equal(report.textFrames[0].name, null);
  assert.equal(report.textFrames[0].objectStyleId, '8');
  assert.equal(report.pages[0].name, null);
  assert.equal(report.pages[0].appliedMasterId, '19');
  assert.deepEqual(report.styles.find((style: any) => style.kind === 'object'), { id: '8', kind: 'object', name: null });
  assert.deepEqual(report.stories[0].frameIds, ['4']);
  assert.deepEqual(report.stories[0].paragraphStyleIds, ['5']);
  assert.deepEqual(report.stories[0].characterStyleIds, ['6']);
  assert.equal(report.links[0].state, 'NORMAL');
  assert.equal(JSON.stringify(report).includes('must-not-emit'), false);
  assert.equal(JSON.stringify(report).includes('private/must-not-emit.jpg'), false);
  for (const privateLabel of [
    'Unpublished editorial sentence on this frame', 'Page prose must not leave the host', 'Master prose must not leave the host',
    'Paragraph prose must not leave the host', 'Character prose must not leave the host', 'Object prose must not leave the host',
  ]) assert.equal(JSON.stringify(report).includes(privateLabel), false, `report leaked ${privateLabel}`);
  assert.equal('contents' in report.stories[0], false);
  context.click();
  assert.equal(context.elements.report.value.length > 0, true);
});

test('aggregate record budget refuses many individually bounded Story paragraph and style-range collections', () => {
  const manyRows = Array.from({ length: 4500 }, () => ({ appliedParagraphStyle: { name: 'Body' } }));
  const manyRanges = Array.from({ length: 4500 }, () => ({ appliedCharacterStyle: { name: 'None' } }));
  const source = syntheticDocument();
  const originalStory = (source as any).stories.item(0);
  const doc = syntheticDocument({ stories: collection([{ ...originalStory, paragraphs: collection(manyRows), textStyleRanges: collection(manyRanges) }]) });
  const context = setup([doc]);
  context.click();
  assert.equal(context.elements.report.value, '');
  assert.match(context.elements.status.textContent, /refused/);
});

test('wrong identity, ambiguous or modified documents, and malformed targets fail closed', () => {
  const wrongId = setup([syntheticDocument({ id: 99 })]);
  wrongId.click();
  assert.equal(wrongId.elements.report.value, '');
  assert.match(wrongId.elements.status.textContent, /refused/);

  const twoDocs = setup([syntheticDocument(), syntheticDocument()]);
  twoDocs.click();
  assert.equal(twoDocs.elements.report.value, '');

  const modified = setup([syntheticDocument({ modified: true })]);
  modified.click();
  assert.equal(modified.elements.report.value, '');

  const malformedTarget = setup([syntheticDocument()], { ...validTarget(), derivativeSha256: 'not-a-hash' });
  malformedTarget.click();
  assert.equal(malformedTarget.elements.report.value, '');
});

test('extracts the exact native path when the DOM fullName is a UXP File entry or filePath is a parent Folder entry', () => {
  const target = validTarget();
  const context = setup([syntheticDocument({ fullName: { nativePath: target.expectedPath } })], target);
  context.click();
  const report = JSON.parse(context.elements.report.value);
  assert.equal(report.document.fullName, target.expectedPath);
  assert.equal(report.document.filePath, target.expectedPath);

  const folderContext = setup([syntheticDocument({
    name: 'fixture.indd',
    fullName: { fsName: target.expectedPath },
    filePath: { fsName: '/synthetic' },
  })], target);
  folderContext.click();
  const folderReport = JSON.parse(folderContext.elements.report.value);
  assert.equal(folderReport.document.fullName, target.expectedPath);
  assert.equal(folderReport.document.filePath, target.expectedPath);
});

test('refuses a native path whose suffix differs after the 256-character inspection boundary', () => {
  const expectedPath = `/synthetic/${'a'.repeat(245)}`;
  assert.equal(expectedPath.length, 256);
  const actualPath = `${expectedPath}/DIFFERENT.indd`;
  assert.ok(actualPath.length > 256);
  const target = { ...validTarget(), expectedPath };
  const context = setup([syntheticDocument({ fullName: actualPath, filePath: actualPath })], target);

  context.click();

  assert.equal(context.elements.report.value, '');
  assert.match(context.elements.status.textContent, /refused/);
});

test('preserves a matching native document path longer than 256 characters exactly', () => {
  const expectedPath = `/synthetic/${'a'.repeat(300)}.indd`;
  const target = { ...validTarget(), expectedPath };
  const context = setup([syntheticDocument({ fullName: expectedPath, filePath: expectedPath })], target);

  context.click();

  const report = JSON.parse(context.elements.report.value);
  assert.equal(report.target.expectedPath, expectedPath);
  assert.equal(report.document.fullName, expectedPath);
  assert.equal(report.document.filePath, expectedPath);
});
