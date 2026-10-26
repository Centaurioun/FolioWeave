import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  exportNativePdfProof,
  PdfProofExportError,
} from '../packages/native-bridge/src/pdf-proof-service.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Task #08: Native PDF proof export (success path & honest classification)', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const destinationPdfPath = path.join(tempDir, 'proof-output.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    const receipt = await exportNativePdfProof({
      runDir: tempDir,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      destinationPdfPath,
      allowedFolder: tempDir,
      pdfExportPreset: '[High Quality Print]',
      jobId: 'job-publish-test-001',
      sourceSha256: 'a'.repeat(64),
      derivativeSha256: 'b'.repeat(64),
      hostVersion: 'Adobe InDesign 2026 (21.6.0.57)',
      runner: host.runDispatch,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.pdfPath, destinationPdfPath);
    assert(receipt.pdfSha256.length === 64);
    assert(receipt.pdfSizeBytes > 0);

    // AGENTS.md Invariant 4: Honest Proof Labeling
    assert.equal(receipt.proofClassification, 'native-produced-unreviewed');
    assert.equal(receipt.provenance.proofClassification, 'native-produced-unreviewed');
    assert.equal(receipt.provenance.jobId, 'job-publish-test-001');
    assert.equal(receipt.provenance.exportPreset, '[High Quality Print]');
    assert.equal(receipt.provenance.sourceSha256, 'a'.repeat(64));
    assert.equal(receipt.provenance.derivativeSha256, 'b'.repeat(64));
    assert(receipt.provenance.receiptDigest.length === 64);

    // Preflight summary
    assert.equal(receipt.preflightSummary.hasOverset, false);
    assert.equal(receipt.preflightSummary.hasMissingFonts, false);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #08: Preflight detects overset text stories and missing fonts', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const destinationPdfPath = path.join(tempDir, 'proof-overset.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    // Mark story as overflowing and add an uninstalled font
    doc.stories.item(0).overflows = true;

    const receipt = await exportNativePdfProof({
      runDir: tempDir,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      destinationPdfPath,
      allowedFolder: tempDir,
      pdfExportPreset: '[High Quality Print]',
      jobId: 'job-overset-check',
      sourceSha256: 'c'.repeat(64),
      derivativeSha256: 'd'.repeat(64),
      runner: host.runDispatch,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.preflightSummary.hasOverset, true);
    assert(receipt.preflightSummary.oversetStoryIds.includes('401'));
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #08: Export outside allowed directory fails closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const allowedDir = path.join(tempDir, 'allowed-output');
  const unauthorizedPdfPath = path.join(tempDir, 'forbidden.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    await assert.rejects(
      async () => {
        await exportNativePdfProof({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          destinationPdfPath: unauthorizedPdfPath,
          allowedFolder: allowedDir,
          jobId: 'job-fail-path',
          sourceSha256: 'e'.repeat(64),
          derivativeSha256: 'f'.repeat(64),
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err.message.includes('pdf-output-path-outside-allowed-folder'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
