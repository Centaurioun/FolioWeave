import test from 'node:test';
import assert from 'node:assert/strict';
import { loadNativeOperations } from './helpers/native-word-jsx.ts';

class StagedFolder {
  constructor(readonly fsName: string) {}
  exists = true;
  alias = false;
  name = 'Links';
}
class StagedFile {
  constructor(readonly fsName: string) {}
  exists = true;
  alias = false;
  get parent() { return new StagedFolder(this.fsName.slice(0, this.fsName.lastIndexOf('/'))); }
  get name() { return this.fsName.split('/').pop()!; }
}
function row(page: number, hex: string) {
  const sourceSha256 = hex.repeat(64);
  return { page, sourceSha256, name: 'fw-fixed-' + sourceSha256 + '.pdf' };
}
type PageRef = { id: number; documentOffset: number };
type Frame = {
  id: number; label: string; parentPage: PageRef; geometricBounds: number[];
  allGraphics: { itemLink: { isValid: boolean; status: number; filePath: string }; pdfAttributes: { pageNumber: number } }[];
};
function fixedPageHost(folder = '/synthetic/Links') {
  const rows = [row(3, 'a'), row(1, 'b')];
  const frames: Frame[] = [];
  const pages = Array.from({ length: 3 }, (_, documentOffset) => {
    const parentPage = { id: documentOffset + 30, documentOffset };
    const pageFrames: Frame[] = [];
    return {
      ...parentPage, bounds: [0, 0, 600, 400], masterPageItems: [],
      pageItems: { get length() { return pageFrames.length; }, item: (index: number) => pageFrames[index] },
      rectangles: {
        add(props: { label: string; geometricBounds: number[] }) {
          const frame = {
            ...props, parentPage, id: frames.length + 100, allGraphics: [] as Frame['allGraphics'],
            place(file: StagedFile) {
              frame.allGraphics.push({
                itemLink: { isValid: true, status: 1, filePath: file.fsName }, pdfAttributes: { pageNumber: 1 },
              });
            },
            fit() {},
          };
          frames.push(frame);
          pageFrames.push(frame);
          return frame;
        },
      },
    };
  });
  const doc = { id: 55, saved: false, modified: false, pages: { length: pages.length, item: (index: number) => pages[index] }, allPageItems: frames };
  const dispatch = loadNativeOperations(doc, {
    Folder: StagedFolder, File: StagedFile, LinkStatus: { NORMAL: 1 },
    PDFCrop: { CROP_MEDIA: 1 }, FitOptions: { PROPORTIONALLY: 1, CENTER_CONTENT: 2 },
  });
  function run(apply: boolean, overrides: object = {}) {
    doc.saved = !apply;
    return dispatch('fixed-page-assets', {
      folder, rows, expectedPhysicalPages: 3, apply, allowUnsaved: apply,
      expectedPath: apply ? null : '/synthetic/word.indd', ...overrides,
    });
  }
  return { frames, rows, run };
}

test('Fixed-page JSX attests ordered observed links and physical page identities at placement and reopen', () => {
  const host = fixedPageHost();
  for (const apply of [true, false]) {
    const receipt = host.run(apply);
    assert.equal(receipt.physicalPages, 3);
    assert.deepEqual(Array.from(receipt.pages as number[]), [3, 1]);
    assert.deepEqual(Array.from(receipt.sourceSha256s as string[]), host.rows.map(row => row.sourceSha256));
    assert.equal(host.frames.length, 2);
  }
});

test('Fixed-page JSX refuses wrong physical page counts or unscoped verification', () => {
  const host = fixedPageHost();
  assert.throws(() => host.run(true, { expectedPhysicalPages: 2 }), /fixed-page-count-mismatch/);
  assert.equal(host.frames.length, 0);
  host.run(true);
  assert.throws(() => host.run(false, { expectedPhysicalPages: 2 }), /fixed-page-count-mismatch/);
  assert.throws(() => host.run(false, { expectedPath: null }), /fixed-page-target-path-required/);
  assert.throws(() => host.run(false, { allowUnsaved: true }), /fixed-page-target-path-required/);
});

test('macOS link path shortening requires corroboration by the exact local resource URI', () => {
  const host = fixedPageHost('/private/tmp/synthetic/Links');
  host.run(true);
  const link = host.frames[0].allGraphics[0].itemLink;
  const original = link.filePath;
  link.filePath = original.slice('/private'.length);
  assert.throws(() => host.run(false), /fixed-page-link-mismatch/);
  Object.assign(link, { linkResourceURI: 'file:' + original });
  assert.deepEqual(Array.from(host.run(false).pages as number[]), [3, 1]);
  Object.assign(link, { linkResourceURI: 'file:' + original.replace('synthetic', 'other') });
  assert.throws(() => host.run(false), /fixed-page-link-mismatch/);
});

test('Fixed-page JSX catches stale labels outside expected pages and link or page drift', () => {
  const host = fixedPageHost();
  host.run(true);
  const frame = host.frames[0];
  host.frames.push({ ...frame, id: 999, parentPage: { id: 31, documentOffset: 1 } });
  assert.throws(() => host.run(false), /fixed-page-stale-label/);
  assert.throws(() => host.run(true), /fixed-page-stale-label/);
  host.frames.pop();
  const prior = frame.parentPage;
  frame.parentPage = { id: 31, documentOffset: 1 };
  assert.throws(() => host.run(false), /fixed-page-identity-mismatch/);
  frame.parentPage = prior;
  frame.allGraphics[0].itemLink.filePath = '/another/Links/' + host.rows[0].name;
  assert.throws(() => host.run(false), /fixed-page-link-mismatch/);
});
