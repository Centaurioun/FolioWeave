import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const base = 'tools/native-inspector/extendscript/';
const runtime = readFileSync(base + 'folioweave-host-runtime.jsx', 'utf8');
const operations = readFileSync(base + 'folioweave-r14-operations.jsx', 'utf8');
const contents = readFileSync(base + 'folioweave-issue-contents.jsx', 'utf8');

export function tocDispatch(doc: object, path: string | null = '/synthetic/folioweave-issue-contents.jsx') {
  const rt = runInNewContext(runtime.replace('return main();',
    'return { isArray, isSafeInt, isNothing, numericId, boundedText, boundedTextSafe, withLiteralText };'
  ), {}, { timeout: 1000 });
  Object.assign(rt, {
    isoNow: () => '2026-12-01T00:00:00.000Z', writeHeartbeat() {},
    getModalState: () => false, findExactTargetDocument: () => doc,
  });
  const context = {
    __FW_TOC_PATH: path,
    app: { documents: [doc] },
    File: class {
      exists = true;
      constructor(readonly fsName: string) {}
    },
    $: {
      global: { __fwRuntime: rt },
      evalFile(file: { fsName: string }) {
        assert.equal(file.fsName, '/synthetic/folioweave-issue-contents.jsx');
        runInNewContext(contents, context, { timeout: 1000 });
      },
    },
  };
  runInNewContext(operations, context, { timeout: 1000 });
  return (params: object) => rt.dispatchR14('update-toc-and-folios', params);
}
