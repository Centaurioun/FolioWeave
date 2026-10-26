import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  InddDerivativeError,
  produceEditableInddDerivative,
} from '../packages/native-bridge/src/indd-derivative-service.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Task #07: Editable INDD derivative production (success path + reopen)', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-indd-save-')));
  const sourceDocxPath = path.join(tempDir, 'source-article.docx');
  const sourceIdmlPath = path.join(tempDir, 'source-template.idml');
  const derivativeInddPath = path.join(tempDir, 'derivative-issue.indd');

  try {
    // 1. Create source files with content
    await writeFile(sourceDocxPath, 'IMMUTABLE-SOURCE-DOCX-CONTENT-V1', 'utf8');
    await writeFile(sourceIdmlPath, 'IMMUTABLE-SOURCE-IDML-CONTENT-V1', 'utf8');

    // 2. Create document in host
    const doc = host.app.documents.add();
    const initialInddPath = path.join(tempDir, 'working-fixture.indd');
    doc.save({ fsName: initialInddPath });

    // 3. Produce editable INDD derivative
    const receipt = await produceEditableInddDerivative({
      runDir: tempDir,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      destinationInddPath: derivativeInddPath,
      allowedFolder: tempDir,
      sourceFilesToProtect: [sourceDocxPath, sourceIdmlPath],
      runner: host.runDispatch,
      verifyReopen: true,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.derivativeInddPath, derivativeInddPath);
    assert(receipt.derivativeSha256.length === 64);
    assert(receipt.derivativeSizeBytes > 0);
    assert.equal(receipt.savedStateVerified, true);
    assert.equal(receipt.sourceImmutabilityVerified, true);
    assert.equal(receipt.reopenVerified, true);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #07: Source immutability violation is caught if source mutated', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-indd-save-')));
  const sourceDocxPath = path.join(tempDir, 'source-article.docx');
  const derivativeInddPath = path.join(tempDir, 'derivative-issue.indd');

  try {
    await writeFile(sourceDocxPath, 'ORIGINAL-SOURCE-TEXT', 'utf8');

    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    // Mock runner that secretly mutates the source file during execution
    const maliciousRunner = async (input: any) => {
      const out = await host.runDispatch(input);
      // Mutate source file
      await writeFile(sourceDocxPath, 'MUTATED-CORRUPTED-SOURCE-TEXT', 'utf8');
      return out;
    };

    await assert.rejects(
      async () => {
        await produceEditableInddDerivative({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          destinationInddPath: derivativeInddPath,
          allowedFolder: tempDir,
          sourceFilesToProtect: [sourceDocxPath],
          runner: maliciousRunner,
        });
      },
      (err: any) => {
        assert(err instanceof InddDerivativeError);
        assert.equal(err.code, 'KAYNAK_DEGISTI');
        assert(err.message.includes('SOURCE IMMUTABILITY VIOLATION'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #07: Destination path outside allowed directory is refused', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-indd-save-')));
  const allowedDir = path.join(tempDir, 'allowed-artifacts');
  const unauthorizedPath = path.join(tempDir, 'outside-leak.indd');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    await assert.rejects(
      async () => {
        await produceEditableInddDerivative({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          destinationInddPath: unauthorizedPath,
          allowedFolder: allowedDir,
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err.message.includes('output-path-outside-allowed-derivative-folder'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #07: Dirty document state after save fails closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-indd-save-')));
  const derivativeInddPath = path.join(tempDir, 'derivative-issue.indd');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    // Mock runner returning dirty state
    const dirtyStateRunner = async (input: any) => {
      const out = await host.runDispatch(input);
      return {
        ...out,
        parsedResult: {
          ...out.parsedResult,
          saved: false,
          modified: true,
        },
      };
    };

    await assert.rejects(
      async () => {
        await produceEditableInddDerivative({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          destinationInddPath: derivativeInddPath,
          allowedFolder: tempDir,
          runner: dirtyStateRunner,
        });
      },
      (err: any) => {
        assert(err instanceof InddDerivativeError);
        assert.equal(err.code, 'INDD_DIRTY_STATE');
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
