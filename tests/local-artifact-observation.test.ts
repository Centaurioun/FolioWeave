import assert from 'node:assert/strict';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, readdir, readFile, realpath, rename, rm, symlink, link, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { observeLocalArtifactRoot, type ArtifactObservationFileSystem } from '../src/server/local-artifact-observation.ts';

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

test('observation hashes multi-chunk blobs via handle.read without calling readFile, and supports readFile fallback mocks', async (t) => {
  const root = await artifactRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalArtifactStore(root);
  await store.load();
  const payload = Buffer.alloc(192 * 1024 + 137, 0x5a);
  payload[payload.length - 1] = 0x3c;
  const source = await store.putSource({ projectId: 'synthetic-project', bytes: payload });

  let blobReadCalls = 0;
  let blobReadFileCalls = 0;
  const base = instrumentReadOnly([]);
  const chunkedFs: ArtifactObservationFileSystem = {
    ...base,
    openRead: async (target) => {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!target.endsWith('.blob')) return handle;
      return {
        stat: () => handle.stat(),
        readFile: async () => {
          blobReadFileCalls += 1;
          throw new Error('readFile must not be called when handle.read is available');
        },
        read: async (buffer, offset, length, position) => {
          blobReadCalls += 1;
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      };
    },
  };

  const stable = await observeLocalArtifactRoot(root, chunkedFs);
  assert.equal(stable.state, 'stable');
  assert.deepEqual(stable.corruptArtifactIds, []);
  assert.equal(blobReadFileCalls, 0);
  assert.ok(blobReadCalls >= 4, `expected >= 4 chunked reads for >192 KiB blob, got ${blobReadCalls}`);

  // Fallback mock omitting handle.read should still verify via handle.readFile()
  let fallbackReadFileCalls = 0;
  const fallbackFs: ArtifactObservationFileSystem = {
    ...base,
    openRead: async (target) => {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!target.endsWith('.blob')) return handle;
      return {
        stat: () => handle.stat(),
        readFile: async () => {
          fallbackReadFileCalls += 1;
          return handle.readFile();
        },
        close: () => handle.close(),
      };
    },
  };
  const fallbackResult = await observeLocalArtifactRoot(root, fallbackFs);
  assert.equal(fallbackResult.state, 'stable');
  assert.equal(fallbackReadFileCalls, 1);

  // Corrupting a byte in the final chunk is detected as corrupt
  const blobPath = path.join(root, 'objects', 'source', `${source.artifactId}.blob`);
  const tampered = Buffer.from(payload);
  tampered[tampered.length - 1] ^= 0xff;
  await writeFile(blobPath, tampered, { mode: 0o600 });

  const corrupt = await observeLocalArtifactRoot(root, chunkedFs);
  assert.equal(corrupt.state, 'consistency-not-established');
  assert.deepEqual(corrupt.corruptArtifactIds, [source.artifactId]);
});

test('large corrupt-entry classification uses Set lookup and returns sorted deduplicated IDs', async () => {
  const count = 4_000;
  const root = '/synthetic-observation-root';
  const manifestPath = path.join(root, 'artifact-manifest-v1.json');
  const objectsDir = path.join(root, 'objects');
  const sourceDir = path.join(objectsDir, 'source');
  const derivativeDir = path.join(objectsDir, 'derivative');
  const reportDir = path.join(objectsDir, 'report');

  const expectedCorruptIds: string[] = [];
  const artifacts = [];
  const sourceNames: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const hex = i.toString(16).padStart(12, '0');
    const artifactId = `art_00000000-0000-4000-8000-${hex}`;
    expectedCorruptIds.push(artifactId);
    sourceNames.push(`${artifactId}.blob`);
    artifacts.push({
      schemaVersion: 1 as const,
      artifactId,
      kind: 'source' as const,
      projectId: 'synthetic-project',
      sha256: 'a'.repeat(64),
      sizeBytes: 16,
      createdAt: '2026-01-01T00:00:00.000Z',
      validationStatus: 'unverified' as const,
      cleanupEligible: false,
    });
  }
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts }));

  const makeStat = (opts: { dir?: boolean; size?: number; mode?: number; ino: number }) => ({
    dev: 1,
    ino: opts.ino,
    size: opts.size ?? 0,
    mtimeMs: 1_700_000_000_000,
    nlink: 1,
    mode: opts.mode ?? (opts.dir ? 0o40700 : 0o100600),
    isDirectory: () => Boolean(opts.dir),
    isFile: () => !opts.dir,
    isSymbolicLink: () => false,
  }) as Stats;

  const dirEntries = new Map<string, string[]>([
    [root, ['artifact-manifest-v1.json', 'objects']],
    [objectsDir, ['source', 'derivative', 'report']],
    [sourceDir, sourceNames],
    [derivativeDir, []],
    [reportDir, []],
  ]);

  const fs: ArtifactObservationFileSystem = {
    lstat: async (target) => {
      if (target === root) return makeStat({ dir: true, ino: 1 });
      if (target === objectsDir) return makeStat({ dir: true, ino: 2 });
      if (target === sourceDir) return makeStat({ dir: true, ino: 3 });
      if (target === derivativeDir) return makeStat({ dir: true, ino: 4 });
      if (target === reportDir) return makeStat({ dir: true, ino: 5 });
      if (target === manifestPath) return makeStat({ size: manifestBytes.length, ino: 6 });
      // Mark every blob as group-readable (unsafe) so all 4,000 enter unsafeEntries without opening each blob
      return makeStat({ size: 16, mode: 0o100644, ino: 7 });
    },
    openDirectory: async (target) => {
      const names = dirEntries.get(target);
      if (!names) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return (async function* () {
        for (const name of names) yield { name };
      })();
    },
    openRead: async (target) => {
      assert.equal(target, manifestPath);
      const stat = makeStat({ size: manifestBytes.length, ino: 6 });
      return {
        stat: async () => stat,
        readFile: async () => manifestBytes,
        close: async () => undefined,
      };
    },
  };

  const startedAt = Date.now();
  const result = await observeLocalArtifactRoot(root, fs);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.state, 'consistency-not-established');
  assert.equal(result.corruptArtifactIds.length, count);
  assert.deepEqual(result.corruptArtifactIds, expectedCorruptIds.slice().sort());
  assert.equal(result.unsafeEntries.length, count);
  assert.ok(elapsedMs < 5_000, `expected O(N) corrupt classification to finish quickly, took ${elapsedMs}ms`);
});
