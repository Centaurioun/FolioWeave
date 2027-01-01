import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { buildSampleSourceProofPdfBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { inspectDraftLinks } from '../src/server/production/native-draft-links.ts';
import { sha256Hex } from '../src/server/production/delivery-files.ts';
import { evaluateNativeImageAndLinkQc } from '../src/server/production/neon106/native-stage-document.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';

test('draft inventory accounts for each placement, hashes each source and reads dates from staged files', async t => {
  const runDir = await realpath(await mkdtemp(join(tmpdir(), 'fw-draft-links-')));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  await mkdir(join(runDir, 'Links'), { mode: 0o700 });
  const sources = new Map([
    ['raster', Buffer.from('89504e470d0a1a0a00', 'hex')],
    ['fixed', buildSampleSourceProofPdfBuffer()],
  ]);
  const projectId = 'synthetic-issue';
  const records = new Map([...sources].map(([fileId, bytes]) => [fileId, {
    fileId, projectId, kind: fileId === 'fixed' ? 'pdf' : 'image', status: 'parsed',
    mimeType: fileId === 'fixed' ? 'application/pdf' : 'image/png', sizeBytes: bytes.length, sha256: sha256Hex(bytes),
  }]));
  const repo = {
    getFile: (fileId: string) => records.get(fileId), getFileBuffer: (fileId: string) => sources.get(fileId),
  } as unknown as ProjectRepository;
  const raster = { fileId: 'raster', sourceSha256: records.get('raster')!.sha256 };
  const fixed = { fileId: 'fixed', sourceSha256: records.get('fixed')!.sha256 };
  const plan = { projectId, plannedImages: [raster, raster] } as VersionedIssuePlan;
  const rasterPath = 'Links/fw-' + raster.sourceSha256 + '.png';
  const fixedPath = 'Links/fw-fixed-' + fixed.sourceSha256 + '.pdf';
  const stamp = new Date(1700000000091);
  for (const [name, id] of [[rasterPath, 'raster'], [fixedPath, 'fixed']]) {
    await writeFile(join(runDir, name), sources.get(id)!, { mode: 0o600 });
    await utimes(join(runDir, name), stamp, stamp);
  }
  const inspect = () => inspectDraftLinks({ repo, plan, runDir }, [fixed, fixed]);
  const before = await inspect();
  assert.equal(before.placements, 4);
  assert.deepEqual(before.placementNames, [rasterPath, rasterPath, fixedPath, fixedPath]);
  assert.deepEqual(before.links.map(entry => entry.name), [rasterPath, fixedPath]);
  assert.ok(before.links.every(link => link.mtimeMs === stamp.getTime()));
  const changed = new Date(stamp.getTime() - 2000);
  await utimes(join(runDir, fixedPath), changed, changed);
  assert.notEqual((await inspect()).digest, before.digest);
  sources.set('fixed', Buffer.alloc(records.get('fixed')!.sizeBytes));
  await assert.rejects(inspect, /FIXED_PAGE_SOURCE_CHANGED/);
  assert.equal(sha256Hex(sources.get('raster')!), raster.sourceSha256);
});

test('reopened link QC counts every fixed PDF and rejects absent, stale or extraneous links without raster plans', async () => {
  const mock = createMockNativeRunner();
  const target = { nativeDocumentId: '42', filePath: '/synthetic/derivative.indd' };
  const summary = {
    total: 2, normal: 2, embedded: 0, unknown: 0, missing: 0, modified: 0,
    roots: { inside: 2, outside: 0, unresolved: 0 },
  };
  type Summary = Omit<typeof summary, 'roots'> & { roots?: typeof summary.roots };
  async function evaluate(linkSummary: Summary | undefined, fixedPagePlacements = 2, modified = false) {
    const runner: AppleEventScriptRunner = async request => {
      assert.equal(request.params.allowUnsaved, false);
      const response = await mock(request);
      const { parsedResult } = response;
      const document = { ...parsedResult.document, modified };
      return { ...response, parsedResult: { ...parsedResult, linkSummary, document } };
    };
    const ctx = { plan: { plannedImages: [] }, runDir: '/synthetic', runner } as unknown as NativeStageContext;
    return evaluateNativeImageAndLinkQc(ctx, target, 300, false, { reopened: true, fixedPagePlacements });
  }
  assert.equal((await evaluate(summary)).status, 'completed');
  assert.equal((await evaluate(summary, 0)).status, 'failed');
  assert.equal((await evaluate({ ...summary, total: 0, normal: 0, roots: { ...summary.roots, inside: 0 } }, 0)).status, 'completed');
  for (const result of [
    undefined, { ...summary, roots: undefined },
    { ...summary, roots: { inside: 1, outside: 1, unresolved: 0 } },
    { ...summary, roots: { inside: 1, outside: 0, unresolved: 1 } },
    { ...summary, roots: { inside: 1, outside: 0, unresolved: 0 } },
    { ...summary, normal: 1, modified: 1 }, { ...summary, normal: 1, unknown: 1 },
    { ...summary, normal: 1, embedded: 1 }, { ...summary, normal: 1, missing: 1 },
  ]) assert.equal((await evaluate(result)).errorCode, 'NATIVE_IMAGE_QC_FAILED');
  await assert.rejects(evaluate(summary, 2, true), /NATIVE_TARGET_DOCUMENT_CHANGED/);
});
