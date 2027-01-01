import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, readdir, readFile, realpath, rename, rm, symlink, link, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { observeLocalArtifactRoot, type ArtifactObservationFileSystem, type ReadOnlyArtifactHandle } from '../src/server/local-artifact-observation.ts';

async function artifactRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-observation-')));
  const store = new LocalArtifactStore(root);
  await store.load();
  return root;
}

function instrumentReadOnly(calls: string[], onRead?: (op: string, target: string) => void | Promise<void>): ArtifactObservationFileSystem {
  return {
    lstat: async (target) => { calls.push(`lstat:${target}`); await onRead?.('lstat', target); return lstat(target, { bigint: false }); },
    openDirectory: async (target) => {
      calls.push(`open-directory:${target}`);
      await onRead?.('open-directory', target);
      return opendir(target);
    },
    openRead: async (target) => {
      calls.push(`open-read:${target}`);
      await onRead?.('open-read', target);
      return open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    },
  };
}

async function treeBytes(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const target = path.join(directory, name);
      const stat = await lstat(target);
      const relative = path.relative(root, target);
      if (stat.isDirectory()) await visit(target);
      else result.set(relative, `${stat.mode}:${stat.nlink}:${(await readFile(target)).toString('base64')}`);
    }
  }
  await visit(root);
  return result;
}

test('read-only observation reports an orphan deterministically without changing files', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalArtifactStore(root);
  await store.load();
  const source = await store.putSource({ projectId: 'synthetic-project', bytes: Buffer.from('synthetic source') });
  const orphanId = 'art_00000000-0000-4000-8000-000000000001';
  await writeFile(path.join(root, 'objects', 'source', `${orphanId}.blob`), Buffer.from('orphan bytes'), { mode: 0o600 });
  const before = await treeBytes(root);
  const calls: string[] = [];
  const fs = instrumentReadOnly(calls);

  const first = await observeLocalArtifactRoot(root, fs);
  const second = await observeLocalArtifactRoot(root, fs);

  assert.equal(first.state, 'stable');
  assert.deepEqual(first.orphanFileIds, [orphanId]);
  assert.deepEqual(first.missingArtifactIds, []);
  assert.deepEqual(first.corruptArtifactIds, []);
  assert.equal(first.reason, undefined);
  assert.deepEqual(second, first);
  assert.equal(source.kind, 'source');
  assert.deepEqual(await treeBytes(root), before, 'the observation pass must not modify or leave a transient artifact');
  assert.ok(calls.every((call) => /^(lstat|open-directory|open-read):/.test(call)));
  assert.ok(calls.some((call) => call.startsWith('open-read:')));
});

test('missing root and manifest fail closed without creating a directory or manifest', async (t) => {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-observation-missing-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const missingRoot = path.join(parent, 'not-created');
  const missing = await observeLocalArtifactRoot(missingRoot);
  assert.equal(missing.state, 'consistency-not-established');
  assert.equal(missing.reason, 'artifact-root-missing');
  await assert.rejects(lstat(missingRoot), { code: 'ENOENT' });

  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await rm(path.join(root, 'artifact-manifest-v1.json'));
  const absentManifest = await observeLocalArtifactRoot(root);
  assert.equal(absentManifest.state, 'consistency-not-established');
  assert.equal(absentManifest.reason, 'artifact-manifest-missing');
  await assert.rejects(lstat(path.join(root, 'artifact-manifest-v1.json')), { code: 'ENOENT' });
});

test('invalid manifest and unterminated journal-like content are never repaired', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'artifact-manifest-v1.json');
  const original = await readFile(manifestPath);
  await writeFile(manifestPath, Buffer.from('{"schemaVersion":1,"artifacts":['), { mode: 0o600 });
  await writeFile(path.join(root, 'orphan-tail.fixture'), Buffer.from('unterminated synthetic tail'), { mode: 0o600 });
  const before = await treeBytes(root);

  const result = await observeLocalArtifactRoot(root);

  assert.equal(result.state, 'consistency-not-established');
  assert.equal(result.reason, 'artifact-manifest-invalid');
  assert.deepEqual(await treeBytes(root), before);
  assert.notDeepEqual(await readFile(manifestPath), original, 'the test fixture is invalid, and observation must leave it invalid');
});

test('symlink and hard-linked objects are explicit unsafe findings', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalArtifactStore(root);
  await store.load();
  const valid = await store.putSource({ projectId: 'synthetic-project', bytes: Buffer.from('source') });
  const validPath = path.join(root, 'objects', 'source', `${valid.artifactId}.blob`);
  await link(validPath, path.join(root, 'objects', 'source', 'art_00000000-0000-4000-8000-000000000002.blob'));
  await symlink(validPath, path.join(root, 'objects', 'report', 'art_00000000-0000-4000-8000-000000000003.blob'));

  const result = await observeLocalArtifactRoot(root);

  assert.equal(result.state, 'consistency-not-established');
  assert.ok(result.unsafeEntries.includes(`objects/source/${valid.artifactId}.blob`));
  assert.ok(result.unsafeEntries.includes('objects/report/art_00000000-0000-4000-8000-000000000003.blob'));
  assert.deepEqual(result.corruptArtifactIds, [valid.artifactId]);
});

test('concurrent manifest replacement during observation is detected and not presented as a stable plan', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'artifact-manifest-v1.json');
  const replacementPath = path.join(root, 'artifact-manifest-replacement.fixture');
  const manifestBytes = await readFile(manifestPath);
  let changed = false;
  const calls: string[] = [];
  const fs = instrumentReadOnly(calls, async (op, target) => {
    if (!changed && op === 'open-directory' && target === path.join(root, 'objects', 'source')) {
      changed = true;
      await writeFile(replacementPath, manifestBytes, { mode: 0o600 });
      await rename(replacementPath, manifestPath);
    }
  });
  const result = await observeLocalArtifactRoot(root, fs);
  assert.ok(changed);
  assert.ok(await lstat(manifestPath));
  assert.notEqual(result.state, 'stable');
  assert.equal(result.state, 'unstable');
});

test('filesystem read failure never returns a partial result as complete', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = instrumentReadOnly([]);
  const fs: ArtifactObservationFileSystem = {
    ...base,
    openDirectory: async (target) => {
      if (target.endsWith(path.join('objects', 'derivative'))) throw Object.assign(new Error('synthetic read failure'), { code: 'EIO' });
      return opendir(target);
    },
  };
  const result = await observeLocalArtifactRoot(root, fs);
  assert.equal(result.state, 'consistency-not-established');
  assert.equal(result.reason, 'artifact-kind-directory-unreadable:derivative');
  assert.deepEqual(result.orphanFileIds, []);
  assert.deepEqual(result.missingArtifactIds, []);
  assert.deepEqual(result.corruptArtifactIds, []);
});

test('read-only observation port exposes no write, lease, or recovery operation', async () => {
  const keys = Object.keys(instrumentReadOnly([])).sort();
  assert.deepEqual(keys, ['lstat', 'openDirectory', 'openRead']);
});

test('unexpected direct objects entries are not omitted from a stable observation', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'objects', 'foreign-kind'));

  const result = await observeLocalArtifactRoot(root);

  assert.equal(result.state, 'consistency-not-established');
  assert.deepEqual(result.unsafeEntries, ['objects/foreign-kind']);
});

test('entry and byte bounds are checked before opening an object', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const objectPath = path.join(root, 'objects', 'source', 'art_00000000-0000-4000-8000-000000000004.blob');
  await writeFile(objectPath, Buffer.from('synthetic orphan'), { mode: 0o600 });
  let opened = 0;
  const base = instrumentReadOnly([]);
  const fs: ArtifactObservationFileSystem = {
    ...base,
    openDirectory: async (target) => target === path.join(root, 'objects', 'source')
      ? (async function* () { for (let i = 0; i < 20_001; i += 1) yield { name: `unexpected-${i}` }; })()
      : opendir(target),
    openRead: async (target) => { opened += 1; return open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); },
  };
  const tooMany = await observeLocalArtifactRoot(root, fs);
  assert.equal(tooMany.reason, 'artifact-observation-entry-limit-exceeded');
  assert.equal(opened, 1, 'only the manifest may be opened before the per-directory entry bound is enforced');

  opened = 0;
  const byteLimitedFs: ArtifactObservationFileSystem = {
    ...base,
    lstat: async (target) => {
      const stat = await lstat(target, { bigint: false });
      if (target === objectPath) Object.defineProperty(stat, 'size', { value: 1024 * 1024 * 1024 + 1 });
      return stat;
    },
    openRead: async (target) => { opened += 1; return open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); },
  };
  const tooLarge = await observeLocalArtifactRoot(root, byteLimitedFs);
  assert.equal(tooLarge.reason, 'artifact-observation-size-limit-exceeded');
  assert.equal(opened, 1, 'only the manifest may be opened before an oversized object is refused');
});

test('observation hashes multi-chunk blobs via 64 KiB read calls and supports readFile fallback mocks', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalArtifactStore(root);
  await store.load();
  const payload = Buffer.alloc(192 * 1024 + 123, 0x42);
  payload[payload.length - 1] = 0x7f;
  const source = await store.putSource({ projectId: 'synthetic-project', bytes: payload });
  const blobPath = path.join(root, 'objects', 'source', `${source.artifactId}.blob`);

  let blobReadCalls = 0;
  let blobReadFileCalls = 0;
  let maxChunkRequested = 0;
  const base = instrumentReadOnly([]);
  const chunkedFs: ArtifactObservationFileSystem = {
    ...base,
    openRead: async (target) => {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (target !== blobPath) return handle;
      const wrapped: ReadOnlyArtifactHandle = {
        stat: () => handle.stat(),
        read: async (buffer, offset, length, position) => {
          blobReadCalls += 1;
          if (length > maxChunkRequested) maxChunkRequested = length;
          return handle.read(buffer, offset, length, position);
        },
        readFile: async () => {
          blobReadFileCalls += 1;
          return handle.readFile();
        },
        close: () => handle.close(),
      };
      return wrapped;
    },
  };

  const chunkedResult = await observeLocalArtifactRoot(root, chunkedFs);
  assert.equal(chunkedResult.state, 'stable');
  assert.deepEqual(chunkedResult.corruptArtifactIds, []);
  assert.deepEqual(chunkedResult.unsafeEntries, []);
  assert.equal(blobReadFileCalls, 0, 'chunked observation must not call readFile on blob handles with read()');
  assert.ok(blobReadCalls >= 4, `expected at least 4 chunked read calls for 192 KiB + 123 B blob, got ${blobReadCalls}`);
  assert.ok(maxChunkRequested <= 64 * 1024, `expected chunk size <= 64 KiB, got ${maxChunkRequested}`);

  // Fallback path: mock handle omits read() and only exposes stat/readFile/close
  let fallbackReadFileCalls = 0;
  const fallbackFs: ArtifactObservationFileSystem = {
    ...base,
    openRead: async (target) => {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (target !== blobPath) return handle;
      const wrapped: ReadOnlyArtifactHandle = {
        stat: () => handle.stat(),
        readFile: async () => {
          fallbackReadFileCalls += 1;
          return handle.readFile();
        },
        close: () => handle.close(),
      };
      return wrapped;
    },
  };

  const fallbackResult = await observeLocalArtifactRoot(root, fallbackFs);
  assert.equal(fallbackResult.state, 'stable');
  assert.equal(fallbackReadFileCalls, 1);

  // Corruption in the final chunk is detected by chunked hashing
  const corrupted = Buffer.from(payload);
  corrupted[corrupted.length - 1] = 0x00;
  await writeFile(blobPath, corrupted, { mode: 0o600 });
  const corruptResult = await observeLocalArtifactRoot(root, chunkedFs);
  assert.equal(corruptResult.state, 'consistency-not-established');
  assert.deepEqual(corruptResult.corruptArtifactIds, [source.artifactId]);
  assert.deepEqual(corruptResult.unsafeEntries, [`objects/source/${source.artifactId}.blob`]);
});

test('large unsafeEntries classification uses linear Set lookup with exact sorted results', async () => {
  const virtualRoot = '/virtual-folioweave-observation-root';
  const manifestPath = path.join(virtualRoot, 'artifact-manifest-v1.json');
  const objectsDir = path.join(virtualRoot, 'objects');
  const sourceDir = path.join(objectsDir, 'source');
  const derivativeDir = path.join(objectsDir, 'derivative');
  const reportDir = path.join(objectsDir, 'report');

  const blobBytes = Buffer.from('synthetic-entry');
  const blobSha = createHash('sha256').update(blobBytes).digest('hex');
  const totalArtifacts = 2_000;
  const artifacts: Array<{
    schemaVersion: 1;
    artifactId: string;
    kind: 'source';
    sha256: string;
    sizeBytes: number;
    createdAt: string;
    projectId: string;
    validationStatus: 'unverified';
    cleanupEligible: false;
  }> = [];
  const sourceNames: string[] = [];
  const expectedCorruptIds: string[] = [];
  const expectedUnsafeEntries: string[] = [];
  const unsafePathSet = new Set<string>();

  for (let i = 0; i < totalArtifacts; i += 1) {
    const artifactId = `art_00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const fileName = `${artifactId}.blob`;
    artifacts.push({
      schemaVersion: 1,
      artifactId,
      kind: 'source',
      sha256: blobSha,
      sizeBytes: blobBytes.length,
      createdAt: '2026-01-01T00:00:00.000Z',
      projectId: 'synthetic-project',
      validationStatus: 'unverified',
      cleanupEligible: false,
    });
    sourceNames.push(fileName);
    if (i % 2 === 1) {
      expectedCorruptIds.push(artifactId);
      expectedUnsafeEntries.push(`objects/source/${fileName}`);
      unsafePathSet.add(path.join(sourceDir, fileName));
    }
  }
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts }));

  const makeStat = (opts: { dir?: boolean; size: number; ino: number; nlink?: number }): Stats => ({
    dev: 1,
    ino: opts.ino,
    size: opts.size,
    mtimeMs: 1_700_000_000_000,
    mode: opts.dir ? 0o040700 : 0o100600,
    nlink: opts.nlink ?? 1,
    isDirectory: () => Boolean(opts.dir),
    isFile: () => !opts.dir,
    isSymbolicLink: () => false,
  }) as unknown as Stats;

  const dirEntries = new Map<string, string[]>([
    [virtualRoot, ['artifact-manifest-v1.json', 'objects']],
    [objectsDir, ['source', 'derivative', 'report']],
    [sourceDir, sourceNames],
    [derivativeDir, []],
    [reportDir, []],
  ]);

  const dirInodes = new Map<string, number>([
    [virtualRoot, 1],
    [objectsDir, 2],
    [sourceDir, 3],
    [derivativeDir, 4],
    [reportDir, 5],
  ]);

  const fileInodes = new Map<string, number>(
    sourceNames.map((name, idx) => [path.join(sourceDir, name), 100 + idx]),
  );

  const virtualFs: ArtifactObservationFileSystem = {
    lstat: async (target) => {
      if (dirInodes.has(target)) return makeStat({ dir: true, size: 0, ino: dirInodes.get(target)! });
      if (target === manifestPath) return makeStat({ size: manifestBytes.length, ino: 10 });
      const ino = fileInodes.get(target);
      if (ino === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return makeStat({ size: blobBytes.length, ino, nlink: unsafePathSet.has(target) ? 2 : 1 });
    },
    openDirectory: async (target) => {
      const names = dirEntries.get(target);
      if (!names) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return (async function* () {
        for (const name of names) yield { name };
      })();
    },
    openRead: async (target) => {
      const bytes = target === manifestPath ? manifestBytes : blobBytes;
      const ino = target === manifestPath ? 10 : fileInodes.get(target)!;
      const stat = makeStat({ size: bytes.length, ino });
      let offset = 0;
      return {
        stat: async () => stat,
        read: async (buffer, bufOffset, length) => {
          if (offset >= bytes.length) return { bytesRead: 0 };
          const copied = bytes.copy(buffer, bufOffset, offset, Math.min(bytes.length, offset + length));
          offset += copied;
          return { bytesRead: copied };
        },
        readFile: async () => bytes,
        close: async () => {},
      };
    },
  };

  const result = await observeLocalArtifactRoot(virtualRoot, virtualFs);
  assert.equal(result.state, 'consistency-not-established');
  assert.deepEqual(result.missingArtifactIds, []);
  assert.deepEqual(result.orphanFileIds, []);
  assert.equal(result.corruptArtifactIds.length, expectedCorruptIds.length);
  assert.deepEqual(result.corruptArtifactIds, expectedCorruptIds.sort());
  assert.deepEqual(result.unsafeEntries, expectedUnsafeEntries.sort());
});
