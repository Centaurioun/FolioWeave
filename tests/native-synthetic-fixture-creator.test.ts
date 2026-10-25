import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const root = process.cwd();
const source = readFileSync(join(root, 'tools/native-inspector/synthetic-fixture-creator/main.js'), 'utf8');
const manifest = JSON.parse(readFileSync(join(root, 'tools/native-inspector/synthetic-fixture-creator/manifest.json'), 'utf8')) as Record<string, any>;

function setup(documentCount = 0) {
  let panels: Record<string, any> = {};
  const calls: string[] = [];
  const elements: Record<string, any> = Object.fromEntries(['create', 'receipt', 'status'].map((id) => [id, {
    value: '', textContent: '', handlers: {} as Record<string, Function>,
    addEventListener(event: string, handler: Function) { this.handlers[event] = handler; },
  }]));
  const syntheticStyle = { id: 15, name: 'FolioWeave Synthetic Body' };
  const syntheticParagraph = { appliedParagraphStyle: null as unknown };
  const syntheticFrame = {
    id: 16,
    contents: '',
    parentStory: { id: 17, paragraphs: { length: 1, item(index: number) { assert.equal(index, 0); return syntheticParagraph; } } },
  };
  const page = {
    textFrames: {
      add(layer: unknown, at: unknown, reference: unknown, properties: Record<string, unknown>) {
        calls.push('textFrames.add');
        assert.equal(layer, undefined);
        assert.equal(at, undefined);
        assert.equal(reference, undefined);
        assert.equal(JSON.stringify(properties.geometricBounds), JSON.stringify([36, 36, 180, 324]));
        assert.equal(properties.name, 'FolioWeave Synthetic Fixture Frame');
        return syntheticFrame;
      },
    },
  };
  const doc = {
    id: 42,
    pages: { length: 1, item(index: number) { assert.equal(index, 0); return page; } },
    paragraphStyles: { add(properties: Record<string, unknown>) { calls.push('paragraphStyles.add'); assert.equal(properties.name, syntheticStyle.name); return syntheticStyle; } },
    save(file: { nativePath: string }) { calls.push('document.save'); this.fullName = file.nativePath; this.filePath = file.nativePath; this.saved = true; this.modified = false; },
    fullName: '', filePath: '', saved: false, modified: true,
  };
  const documents = { length: documentCount, add(showingWindow: boolean) { calls.push('documents.add'); assert.equal(showingWindow, true); return doc; } };
  const tempFolder = {
    nativePath: '/UXP/plugin-temp',
    async createFile(name: string, options: { overwrite: boolean }) {
      calls.push('temporaryFolder.createFile');
      assert.match(name, /^folio-weave-goal-a-task-02-[a-f0-9-]+\.indd$/);
      assert.equal(JSON.stringify(options), JSON.stringify({ overwrite: false }));
      return { name, nativePath: '/UXP/plugin-temp/' + name };
    },
  };
  const sandbox = {
    require(specifier: string) {
      if (specifier === 'indesign') return { app: { documents }, SaveOptions: { NO: 'no' } };
      if (specifier === 'uxp') return {
        entrypoints: { setup(config: any) { panels = config.panels; } },
        storage: { localFileSystem: { async getTemporaryFolder() { calls.push('getTemporaryFolder'); return tempFolder; } } },
      };
      throw new Error(`Unapproved module: ${specifier}`);
    },
    JSON, String, Number, Object, Array, Date, Math, RegExp, Error, Promise,
  };
  runInNewContext(source, sandbox, { timeout: 1000 });
  panels.syntheticFixtureCreatorPanel.create({ getElementById(id: string) { return elements[id]; } });
  return { calls, elements, syntheticFrame, syntheticParagraph, syntheticStyle, click: async () => elements.create.handlers.click() };
}

test('fixture creator is separate, test-only, and limited to plugin temp storage permission', () => {
  assert.deepEqual(manifest.host, { app: 'ID', minVersion: '18.5.0' });
  assert.deepEqual(manifest.requiredPermissions, { localFileSystem: 'plugin' });
  assert.deepEqual(manifest.entrypoints, [{ type: 'panel', id: 'syntheticFixtureCreatorPanel', label: { default: 'Synthetic Fixture Creator (Test Only)' } }]);
  assert.doesNotMatch(source, /request|fullAccess|fetch\s*\(|XMLHttpRequest|require\(['"](?:fs|node:fs|child_process|node:child_process)['"]\)|\beval\s*\(|\bFunction\s*\(/i);
  assert.match(source, /documents\.add\s*\(/);
  assert.match(source, /getTemporaryFolder\s*\(/);
  assert.match(source, /\.save\s*\(/);
  assert.doesNotMatch(readFileSync(join(root, 'tools/native-inspector/a4-read-only-candidate/main.js'), 'utf8'), /documents\.add|\.save\s*\(/);
});

test('no document is created or saved before the explicit setup click', () => {
  const context = setup();
  assert.deepEqual(context.calls, []);
  assert.equal(context.elements.receipt.value, '');
});

test('explicit click creates one synthetic page, story frame, style, and saves only to plugin temp', async () => {
  const context = setup();
  await context.click();
  assert.deepEqual(context.calls, ['documents.add', 'paragraphStyles.add', 'textFrames.add', 'getTemporaryFolder', 'temporaryFolder.createFile', 'document.save']);
  const receipt = JSON.parse(context.elements.receipt.value);
  assert.equal(receipt.kind, 'synthetic-fixture-setup-only');
  assert.equal(receipt.documentId, '42');
  assert.match(receipt.fullName, /^\/UXP\/plugin-temp\/folio-weave-goal-a-task-02-[a-f0-9-]+\.indd$/);
  assert.equal(receipt.pageCount, 1);
  assert.equal(receipt.storyId, '17');
  assert.equal(receipt.textFrameId, '16');
  assert.equal(receipt.paragraphStyleId, '15');
  assert.equal(context.syntheticFrame.contents, 'FolioWeave synthetic inspection fixture.');
  assert.equal(context.syntheticParagraph.appliedParagraphStyle, context.syntheticStyle);
  assert.equal(receipt.savedInPluginTemporaryStorage, true);
  assert.equal(JSON.stringify(receipt).includes('FolioWeave synthetic inspection fixture.'), false);
  await context.click();
  assert.equal(context.calls.filter((call) => call === 'documents.add').length, 1);
});

test('existing open documents refuse setup before any temporary file or document operation', async () => {
  const context = setup(1);
  await context.click();
  assert.deepEqual(context.calls, []);
  assert.equal(context.elements.receipt.value, '');
  assert.match(context.elements.status.textContent, /refused/);
});
