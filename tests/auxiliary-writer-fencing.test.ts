import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { convertReference } from '../src/server/production/reference-template.ts';
import { recoverNativeCopy } from '../src/server/production/recover-native-copy.ts';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function makeTempDir(t: TestContext, prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function pathExists(target: string): Promise<boolean> {
  return lstat(target).then(() => true, () => false);
}

function makeExportRunner(
  idmlBytes: Buffer,
  options: { fail?: boolean; writeRecoveredIndd?: Buffer; onDispatch?: (runDir: string) => Promise<void> },
): AppleEventScriptRunner {
  return async request => {
    await options.onDispatch?.(request.runDir);
    if (options.fail) throw new Error('SYNTHETIC_NATIVE_FAILURE');
    const destination = String(request.params.destinationIdmlPath);
    await writeFile(destination, idmlBytes, { mode: 0o600 });
    if (options.writeRecoveredIndd) {
      await writeFile(join(request.runDir, 'recovered.indd'), options.writeRecoveredIndd, { mode: 0o600 });
    }
    const parsedResult = {
      ok: true,
      recoveryVerified: true,
      operation: 'export-idml-from-indd',
      exportedIdmlPath: destination,
      pageCount: 1,
      spreadCount: 1,
      storyCount: 1,
      missingFonts: [],
      linkSummary: { total: 1, missing: 0 },
    };
    return {
      ok: true,
      parsedResult,
      resultJson: JSON.stringify(parsedResult),
      paramsPath: join(request.runDir, 'params.json'),
      resultPath: join(request.runDir, 'result.json'),
      bootstrapPath: join(request.runDir, 'bootstrap.jsx'),
      heartbeatPath: join(request.runDir, 'heartbeat.json'),
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
      scriptPath: join(request.runDir, 'synthetic.jsx'),
    };
  };
}

async function buildExtractedDraft(t: TestContext) {
  const extractedRoot = await makeTempDir(t, 'fw-extracted-');
  const runRef = sha('recovery-run');
  const uuid = '11111111-2222-4333-8444-555555555555';
  const inddName = `derivative-${runRef.slice(0, 12)}-${uuid}.indd`;
  const pdfName = `proof-${runRef.slice(0, 12)}-${uuid}.pdf`;
  const inddBytes = Buffer.from('synthetic source indd');
  const pdfBytes = Buffer.from('synthetic source pdf');
  const linkBytes = Buffer.from('synthetic linked image');
  const linkSha = sha(linkBytes);
  const linkName = `Links/fw-${linkSha}.jpg`;
  const mtimeMs = 1_700_000_000_000;
  await mkdir(join(extractedRoot, 'Links'), { mode: 0o700 });
  await writeFile(join(extractedRoot, inddName), inddBytes, { mode: 0o600 });
  await writeFile(join(extractedRoot, pdfName), pdfBytes, { mode: 0o600 });
  await writeFile(join(extractedRoot, linkName), linkBytes, { mode: 0o600 });
  await utimes(join(extractedRoot, linkName), new Date(mtimeMs), new Date(mtimeMs));
  const linkEntry = { name: linkName, sha256: linkSha, sizeBytes: linkBytes.length, mtimeMs };
  const placements = [{ name: linkName, sha256: linkSha, sizeBytes: linkBytes.length }];
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: '1.1.0',
    packageScope: 'native-stage-draft',
    validationStatus: 'inventory-verified',
    coverage: 'planned-links-only',
    fontsIncluded: false,
    publicationApproved: false,
    printReady: false,
    relocationVerified: false,
    projectRestoreCompleted: false,
    requiresNativeReopen: true,
    requiresEditorialApproval: true,
    runRef,
    stage: 'native_proof_render',
    proofDigest: sha('proof-digest'),
    draftLinksSha256: sha(JSON.stringify(['native-draft-links-v1', placements, [linkEntry]])),
    pageCount: 1,
    indd: { name: inddName, sha256: sha(inddBytes), sizeBytes: inddBytes.length },
    pdf: { name: pdfName, sha256: sha(pdfBytes), sizeBytes: pdfBytes.length },
    linkInventory: [linkEntry],
    placementNames: [linkName],
  }));
  await writeFile(join(extractedRoot, 'manifest.json'), manifest, { mode: 0o600 });
  return { root: extractedRoot, manifestSha256: sha(manifest) };
}

test('convertReference uses a private 0o700 os.tmpdir directory outside dataRoot and cleans up on success and failure', async t => {
  const dataRoot = await makeTempDir(t, 'fw-ref-data-');
  const lockDir = await makeTempDir(t, 'fw-ref-lock-');
  const lockFilePath = join(lockDir, 'host.lock');
  const canonicalTmp = await realpath(tmpdir());
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const observedDirs: string[] = [];

  const output = await convertReference(Buffer.from('synthetic indd'), dataRoot, process.env, {
    allowLaunch: false,
    lockFilePath,
    runner: makeExportRunner(idmlBytes, {
      onDispatch: async runDir => {
        observedDirs.push(runDir);
        assert.ok(runDir.startsWith(canonicalTmp + sep));
        assert.equal(runDir.startsWith(dataRoot + sep), false);
        assert.equal((await lstat(runDir)).mode & 0o777, 0o700);
      },
    }),
  });
  assert.deepEqual(output, idmlBytes);
  assert.deepEqual(await readdir(dataRoot), []);
  assert.equal(await pathExists(observedDirs[0]), false);

  await assert.rejects(
    convertReference(Buffer.from('synthetic indd'), dataRoot, process.env, {
      allowLaunch: false,
      lockFilePath,
      runner: makeExportRunner(idmlBytes, {
        fail: true,
        onDispatch: async runDir => {
          observedDirs.push(runDir);
          assert.ok(runDir.startsWith(canonicalTmp + sep));
          assert.equal((await lstat(runDir)).mode & 0o777, 0o700);
        },
      }),
    }),
    /SYNTHETIC_NATIVE_FAILURE/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  assert.equal(await pathExists(observedDirs[1]), false);
});

test('recoverNativeCopy stages in a private 0o700 os.tmpdir directory outside dataRoot and cleans up on failure', async t => {
  const dataRoot = await makeTempDir(t, 'fw-rec-data-');
  const lockDir = await makeTempDir(t, 'fw-rec-lock-');
  const canonicalTmp = await realpath(tmpdir());
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const extracted = await buildExtractedDraft(t);
  const previousDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataRoot;
  t.after(() => {
    if (previousDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = previousDataDir;
  });

  let failedRunDir = '';
  await assert.rejects(
    recoverNativeCopy(extracted, false, {
      lockFilePath: join(lockDir, 'host-fail.lock'),
      runner: makeExportRunner(idmlBytes, {
        fail: true,
        onDispatch: async runDir => {
          failedRunDir = runDir;
          assert.ok(runDir.startsWith(canonicalTmp + sep));
          assert.equal(runDir.startsWith(dataRoot + sep), false);
          assert.equal((await lstat(runDir)).mode & 0o777, 0o700);
        },
      }),
    }),
    /SYNTHETIC_NATIVE_FAILURE/,
  );
  assert.deepEqual(await readdir(dataRoot), []);
  assert.equal(await pathExists(failedRunDir), false);

  const recoveredIndd = Buffer.from('synthetic recovered indd');
  const result = await recoverNativeCopy(extracted, false, {
    lockFilePath: join(lockDir, 'host-ok.lock'),
    runner: makeExportRunner(idmlBytes, { writeRecoveredIndd: recoveredIndd }),
  });
  const recoveredDir = dirname(result.path);
  t.after(() => rm(recoveredDir, { recursive: true, force: true }));
  assert.ok(recoveredDir.startsWith(canonicalTmp + sep));
  assert.equal(recoveredDir.startsWith(dataRoot + sep), false);
  assert.equal((await lstat(recoveredDir)).mode & 0o777, 0o700);
  assert.equal(result.sha256, sha(recoveredIndd));
  assert.deepEqual(await readdir(dataRoot), []);
});
