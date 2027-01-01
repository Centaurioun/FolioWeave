import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx', 'utf8');
const folder = '/synthetic/run';
const stem = 'aaaaaaaaaaaa-39ec22df-8a18-4b38-8b3a-8107707ac792';
const input = {
  expectedNativeDocumentId: 14, allowedFolder: folder, expectedPath: folder + '/derivative-' + stem + '.indd',
  destinationPath: folder + '/proof-' + stem + '.pdf', prepareRevision: true,
};

function host() {
  const calls: string[] = [];
  const doc = {
    saved: true, modified: false, id: 14, fullName: { fsName: input.expectedPath },
    pages: { length: 2 }, spreads: { length: 1 }, stories: [], textFrames: [], fonts: [],
    exportFile() { calls.push('export'); this.modified = true; },
    close() { calls.push('close'); documents.length = 0; },
  };
  const documents = Object.assign([doc], { item: () => documents[0] });
  const app = {
    modalState: false, documents,
    pdfExportPresets: { itemByName: (name: string) => ({ name, isValid: true }) },
    open() {
      calls.push('reopen');
      const next = { ...doc, modified: false, id: 27 };
      documents.push(next);
      return next;
    },
  };
  class File {
    readonly exists: boolean;
    constructor(readonly fsName: string) { this.exists = fsName === input.expectedPath; }
  }
  const dispatch = runInNewContext(source.replace('return main();', 'return handleExportPdfProof;'),
    { app, File, SaveOptions: { NO: 0 } });
  return { doc, calls, dispatch };
}

test('a revision resumes on the clean disk document when synchronous PDF export sets modified', () => {
  const { dispatch, calls } = host();
  const result = dispatch(input, null);
  assert.equal(result.documentId, '14');
  assert.equal(result.continuation.documentId, '27');
  assert.equal(result.continuation.filePath, input.expectedPath);
  assert.equal(result.continuation.modified, false);
  assert.deepEqual(calls, ['export', 'close', 'reopen']);
});

test('ordinary exports keep the target open and pre-existing edits block a revision before export', () => {
  const { dispatch, calls, doc } = host();
  doc.modified = true;
  assert.throws(() => dispatch(input, null), /revision-proof/);
  assert.deepEqual(calls, []);
  doc.modified = false;
  assert.throws(() => dispatch({ ...input, allowedFolder: '/synthetic' }, null), /revision-proof/);
  assert.deepEqual(calls, []);
  dispatch({ ...input, prepareRevision: false }, null);
  assert.deepEqual(calls, ['export']);
});
