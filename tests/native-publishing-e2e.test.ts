import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  executeNativePublishingPipeline,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { runNativePublishingCli } from '../tools/native-inspector/run-native-publishing-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Native Publishing Engine E2E: complete end-to-end publishing pipeline', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    // 1. Prepare synthetic DOCX
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const originalDocxContent = await readFile(sourceDocxPath);

    const opId = 'op-e2e-approved-1';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    // 3. Execute integrated pipeline
    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-e2e-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      options: {
        workspaceRoot: tempDir,
        outputDir: path.join(tempDir, 'output-artifacts'),
        runner: host.runDispatch,
        pdfExportPreset: '[High Quality Print]',
        durableLockOptions: {
          lockFilePath: path.join(tempDir, 'e2e-host.lock'),
        },
      },
    });

    // 4. Assert end-to-end receipt
    assert.equal(receipt.ok, true);
    assert.equal(receipt.jobId, 'job-e2e-001');

    // Host assertions
    assert.equal(receipt.host.preflightDocumentCount, 0);
    assert.equal(receipt.host.postCloseDocumentCount, 0);

    // Story placement assertions (Task #06)
    assert.equal(receipt.placement.targetStoryId, '401');
    assert.equal(receipt.placement.textMatchVerified, true);
    assert(receipt.placement.placedBlockCount > 0);
    assert(receipt.placement.placedCharacterCount > 0);

    // Editable INDD derivative assertions (Task #07)
    assert(receipt.derivativeIndd.path.endsWith('.indd'));
    assert(receipt.derivativeIndd.sha256.length === 64);
    assert(receipt.derivativeIndd.sizeBytes > 0);
    assert.equal(receipt.derivativeIndd.saved, true);

    // Native PDF proof assertions (Task #08)
    assert(receipt.pdfProof.path.endsWith('.pdf'));
    assert(receipt.pdfProof.sha256.length === 64);
    assert(receipt.pdfProof.sizeBytes > 0);
    assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
    assert.equal(receipt.pdfProof.exportPreset, '[High Quality Print]');
    assert.equal(receipt.pdfProof.preflightSummary.hasOverset, false);

    // Provenance digest
    assert(receipt.provenanceDigest.length === 64);

    // Manifest JSON file created on disk (Remediation Task 1)
    const manifestOnDiskRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifestOnDisk = JSON.parse(manifestOnDiskRaw);
    assert.equal(manifestOnDisk.status, 'native-publishing-complete');
    assert.equal(manifestOnDisk.receipt.jobId, 'job-e2e-001');
    assert.equal(manifestOnDisk.receipt.provenanceDigest, receipt.provenanceDigest);

    // Source immutability check
    const docxContentAfter = await readFile(sourceDocxPath);
    assert.deepEqual(docxContentAfter, originalDocxContent);

    // Lock file cleaned up
    const lockExists = await readFile(path.join(tempDir, 'e2e-host.lock')).catch(() => null);
    assert.equal(lockExists, null);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host has open user documents', async () => {
  // Pre-seed host with an existing open document
  const fakeUserDoc = { id: 999, name: 'SecretUnsavedUserWork.indd', saved: false, modified: true };
  const host = createMockExtendScriptHost([fakeUserDoc]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-docs',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('Refusing publish: Adobe InDesign host has 1 open document(s)'));
        return true;
      },
    );

    // Verify user document was not touched or closed
    assert.equal(host.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host is in modal state', async () => {
  const host = createMockExtendScriptHost([], true); // modalState = true
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-modal',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('Adobe InDesign host is currently in a modal state'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: rejects orphan story (uc29) fail-closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']), // uc29 is orphan!
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-orphan-reject',
          docxPath: sourceDocxPath,
          targetStoryId: 'uc29', // Target orphan!
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('YETIM_OYKU_HEDEFLENDI'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine CLI: runNativePublishingCli writes manifest.json to runDir', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-cli-')));

  try {
    const runId = 'cli-test-run-001';
    const outputDir = path.join(tempDir, 'cli-output');

    const result = await runNativePublishingCli(
      [
        '--run-id',
        runId,
        '--output-dir',
        outputDir,
        '--preset',
        '[High Quality Print]',
      ],
      {
        workspaceRoot: tempDir,
        runner: host.runDispatch,
        printStdout: false,
      },
    );

    assert.equal(result.receipt.ok, true);
    assert.equal(result.receipt.runId, runId);

    // Verify manifest.json on disk
    const manifestPath = path.join(result.runDir, 'manifest.json');
    assert.equal(result.manifestPath, manifestPath);
    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
    assert.equal(manifest.receipt.jobId, `job-${runId}`);
    assert.equal(manifest.receipt.provenanceDigest, result.receipt.provenanceDigest);

    // Verify INDD derivative and PDF proof on disk
    const inddStat = await readFile(result.receipt.derivativeIndd.path);
    assert(inddStat.length > 0);
    const pdfStat = await readFile(result.receipt.pdfProof.path);
    assert(pdfStat.length > 0);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: protects templateInddPath in sourceFilesToProtect from in-place mutation', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-tmpl-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const templatePath = path.join(tempDir, 'template.indd');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);

    // Create a mock template INDD file
    const initialTemplateBytes = Buffer.from('MOCK-TEMPLATE-INDD-CONTENT-BEFORE-RUN');
    await writeFile(templatePath, initialTemplateBytes);
    const templateSha256Before = createHash('sha256').update(initialTemplateBytes).digest('hex');

    const opId = 'op-template-approved-1';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-template-issue',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-template-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      templateInddPath: templatePath,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      options: {
        workspaceRoot: tempDir,
        outputDir: path.join(tempDir, 'template-output'),
        runner: host.runDispatch,
        durableLockOptions: {
          lockFilePath: path.join(tempDir, 'template-host.lock'),
        },
      },
    });

    assert.equal(receipt.ok, true);

    // Verify template INDD file bytes were preserved unchanged (Invariant 2)
    const templateBytesAfter = await readFile(templatePath);
    const templateSha256After = createHash('sha256').update(templateBytesAfter).digest('hex');
    assert.equal(templateSha256After, templateSha256Before);
    assert.deepEqual(templateBytesAfter, initialTemplateBytes);

    // Verify derivative INDD is at a separate destination
    assert.notEqual(receipt.derivativeIndd.path, templatePath);
    assert(receipt.derivativeIndd.path.endsWith('.indd'));

    // Verify manifest.json on disk
    const manifestRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
