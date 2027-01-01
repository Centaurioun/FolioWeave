import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import JSZip from 'jszip';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import {
  DEFAULT_INDESIGN_APP_NAME,
} from '../packages/native-bridge/src/r04/runner-types.ts';
import {
  compareInDesignVersions,
  parseInDesignYearFromName,
  resolveDefaultInDesignAppName,
} from '../packages/native-bridge/src/indesign-discovery.ts';
import {
  inspectLocalInDesignHost,
  type LocalHostInventorySource,
} from '../packages/native-bridge/src/pilot-preflight.ts';
import {
  evaluateLiveNativeBridgeStatus,
  isNativeBridgeTransportError,
  recordLiveBridgeExecutionResult,
  recordLiveBridgeStatus,
} from '../packages/native-bridge/src/live-bridge-status.ts';
import { ComposedIdmlVerificationError } from '../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { RunnerSandboxError } from '../packages/native-bridge/src/r04/runner-types.ts';
import { HostPreflightError } from '../packages/native-bridge/src/preflight.ts';
import { placeDocxIntoNativeStory } from '../packages/native-bridge/src/story-placement-service.ts';
import { buildDocxContentLedger, projectDocxLedgerParagraphs } from '../packages/docx-core/src/index.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.ts';
import { NativeDerivativeMaterializer } from '../src/server/native-derivative-materializer.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  withProjectWriterOperation,
} from '../src/server/writer-authority.ts';
import { createAppServer } from '../server.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

function mockInventory(entries: Array<{ appPath: string; bundleVersion: string | null }>): LocalHostInventorySource {
  return {
    platform: 'darwin',
    architecture: 'arm64',
    candidates: async () => entries.map((e) => e.appPath),
    readBundleMetadata: async (appPath) => {
      const version = entries.find((e) => e.appPath === appPath)?.bundleVersion;
      return version ? { version } : undefined;
    },
  };
}

async function createSpacerDocxBuffer(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>İlk paragraf</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>Sonraki paragraf</w:t></w:r></w:p></w:body></w:document>',
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('M1: dynamic InDesign version discovery & multi-install selection chooses highest compatible app', async () => {
  assert.equal(compareInDesignVersions('22.0.1.10', '21.2.0.30'), 1);
  assert.equal(parseInDesignYearFromName('Adobe InDesign 2027'), 2027);
  assert.match(DEFAULT_INDESIGN_APP_NAME, /^Adobe InDesign/);

  const appsRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-m1-apps-'));
  try {
    for (const item of [
      { folder: 'Adobe InDesign 2025', version: '20.4.0.1' },
      { folder: 'Adobe InDesign 2027', version: '22.0.1.10' },
      { folder: 'Adobe InDesign 2026', version: '21.2.0.30' },
    ]) {
      const contentsDir = path.join(appsRoot, item.folder, `${item.folder}.app`, 'Contents');
      await mkdir(contentsDir, { recursive: true });
      await writeFile(
        path.join(contentsDir, 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${item.version}</string></dict></plist>`,
      );
    }

    const discoveredDefault = resolveDefaultInDesignAppName({
      envAppName: '',
      platform: 'darwin',
      applicationRoots: [appsRoot],
    });
    assert.equal(discoveredDefault, 'Adobe InDesign 2027');
  } finally {
    await rm(appsRoot, { recursive: true, force: true });
  }

  const multiReport = await inspectLocalInDesignHost(
    mockInventory([
      { appPath: '/Applications/Adobe InDesign 2025/Adobe InDesign 2025.app', bundleVersion: '20.4.0.1' },
      { appPath: '/Applications/Adobe InDesign 2026/Adobe InDesign 2026.app', bundleVersion: '21.2.0.30' },
      { appPath: '/Applications/Adobe InDesign 2027/Adobe InDesign 2027.app', bundleVersion: '22.0.1.10' },
    ]),
  );
  assert.equal(multiReport.installation, 'installed');
  assert.equal(multiReport.selectedAppName, 'Adobe InDesign 2027');
  assert.equal(multiReport.bundleVersion, '22.0.1.10');
  assert.equal(Boolean(multiReport.selectionAmbiguous), false);
  assert.equal(multiReport.installations.length, 3);

  const tiedReport = await inspectLocalInDesignHost(
    mockInventory([
      { appPath: '/Applications/Custom A/InDesign.app', bundleVersion: '21.0.0' },
      { appPath: '/Applications/Custom B/InDesign.app', bundleVersion: '21.0.0' },
    ]),
  );
  assert.equal(tiedReport.installation, 'unknown');
  assert.equal(tiedReport.selectionAmbiguous, true);
});

test('M1: #362 placeDocxIntoNativeStory uses projectDocxLedgerParagraphs cleanly with empty spacer paragraphs', async () => {
  const docxBuffer = await createSpacerDocxBuffer();
  const sha256 = createHash('sha256').update(docxBuffer).digest('hex');
  const ledger = await buildDocxContentLedger(docxBuffer, {
    articleId: 'art-test',
    sourceFileId: 'file-test',
    fileName: 'spacer.docx',
  });
  const projected = projectDocxLedgerParagraphs(ledger.blocks);
  assert.equal(projected.blocks.length, 2);
  assert.deepEqual(
    projected.blocks.map((b) => b.segmentBlockId),
    ['block-1', 'block-2'],
  );

  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-docx-')));
  try {
    let capturedBlocks: Array<{ sourceBlockId: string; text: string }> = [];
    const opId = 'op-place-spacer-401';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-spacer-doc',
      activeStoryIds: new Set(['uStory1']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['f1']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    const receipt = await placeDocxIntoNativeStory({
      runDir,
      docxBuffer,
      docxSha256: sha256,
      targetDocument: { nativeDocumentId: 1, filePath: '/tmp/synthetic.indd' },
      targetStoryId: 'uStory1',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      operationId: opId,
      runner: async (req) => {
        capturedBlocks = (req.params.blocks as Array<{ sourceBlockId: string; text: string }>) ?? [];
        const storyContents = capturedBlocks.map((b) => b.text).join('\r');
        return {
          stdout: '',
          resultJson: '{}',
          durationMs: 5,
          paramsPath: path.join(runDir, 'params.json'),
          resultPath: path.join(runDir, 'result.json'),
          bootstrapPath: path.join(runDir, 'bootstrap.jsx'),
          heartbeatPath: path.join(runDir, 'heartbeat.json'),
          parsedResult: {
            ok: true,
            storyContents,
            characterCount: storyContents.length,
            paragraphCount: capturedBlocks.length,
            overflows: false,
          },
        };
      },
    });

    assert.equal(receipt.placedBlockCount, 2);
    assert.deepEqual(
      capturedBlocks.map((b) => b.sourceBlockId),
      projected.blocks.map((b) => b.ledgerBlockId),
    );
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M1: live bridge status stays unprobed on fast poll and reflects live execution/probe cache in auto vs manual mode', async () => {
  const dataRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-health-')));
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({ dataRoot, projectRepository: repository, automaticLocal: true });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  try {
    const tokenHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };
    const initialRes = await fetch(`${baseUrl}/api/health`, { headers: tokenHeaders });
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json() as {
      nativeMutationEnabled: boolean;
      renderers: Array<{ connected: boolean }>;
      nativeBridge: { probed: boolean };
    };
    assert.equal(initial.nativeMutationEnabled, false);
    assert.equal(initial.renderers[1]!.connected, false);
    assert.equal(initial.nativeBridge.probed, false);

    recordLiveBridgeExecutionResult(app, {
      ok: true,
      appName: 'Adobe InDesign 2027',
      hostName: 'Adobe InDesign 2027',
      hostVersion: '22.0.1.10',
    });

    const cachedRes = await fetch(`${baseUrl}/api/health`, { headers: tokenHeaders });
    const cached = await cachedRes.json() as {
      nativeMutationEnabled: boolean;
      renderers: Array<{ connected: boolean }>;
      nativeBridge: { selectedAppName: string };
    };
    assert.equal(cached.nativeMutationEnabled, true);
    assert.equal(cached.renderers[1]!.connected, true);
    assert.equal(cached.nativeBridge.selectedAppName, 'Adobe InDesign 2027');

    const statusRes = await fetch(`${baseUrl}/api/operations/native-bridge/status`, {
      headers: {
        Origin: baseUrl,
        Host: new URL(baseUrl).host,
        'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
      },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json() as {
      nativeMutationEnabled: boolean;
      capabilities: string[];
    };
    assert.equal(statusBody.nativeMutationEnabled, true);
    assert.ok(statusBody.capabilities.includes('compose-multi-article'));

    const manualContextKey = {};
    recordLiveBridgeStatus(manualContextKey, {
      probed: true,
      connected: true,
      busy: false,
      selectedAppName: 'Adobe InDesign 2027',
      bundleVersion: '22.0.1.10',
      installations: [],
      hostName: 'Adobe InDesign 2027',
      hostVersion: '22.0.1.10',
      openDocumentCount: 0,
      modalState: false,
      probedAt: new Date().toISOString(),
      reason: 'Ready',
    });
    const manualUnauthorized = await evaluateLiveNativeBridgeStatus(manualContextKey, {
      automaticLocal: false,
      localPairingEnabled: false,
      sessionAuthenticated: false,
      executionAuthorityProvisioned: false,
      approvalKeyConfigured: false,
    });
    assert.equal(manualUnauthorized.connected, true);
    assert.equal(manualUnauthorized.nativeMutationEnabled, false);

    assert.equal(
      isNativeBridgeTransportError(new ComposedIdmlVerificationError('NATIVE_OVERSET_DETECTED', 'overset')),
      false,
    );
    assert.equal(isNativeBridgeTransportError(new Error('EXECUTION_AUTHORITY_SCOPE_STALE')), false);
    assert.equal(
      isNativeBridgeTransportError(new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'osascript failed')),
      true,
    );
    assert.equal(
      isNativeBridgeTransportError(new HostPreflightError('HOST_DIRTY_OPEN_DOCUMENTS', 'dirty')),
      true,
    );
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('M1: #351/#352 NativeJobStore.reloadAndReconcile clears poisoned state after sync and #355/#356/#358 WriterFenceToken guards enforce active lease', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-fence-')));
  const appDataRoot = path.join(root, 'app-data');
  const jobStoreRoot = path.join(root, 'jobs');
  const discoveryPath = path.join(root, 'discovery', 'journal.json');
  const execInputRoot = path.join(root, 'exec-inputs');
  const matRoot = path.join(root, 'mat');

  const lease = await acquireProjectWriterLease(appDataRoot, { createRoot: true });
  const fenceToken = getLeaseWriterFenceToken(lease);
  const repo = new ProjectRepository(path.join(appDataRoot, 'projects-v1'));
  bindProjectRepository(lease, repo);

  try {
    let failSyncOnce = true;
    const jobStore = new NativeJobStore(jobStoreRoot, {
      fenceToken,
      fault: (point) => {
        if (point === 'journal-sync' && failSyncOnce) {
          failSyncOnce = false;
          throw new Error('simulated-sync-failure');
        }
      },
    });
    await withProjectWriterOperation(repo, async () => {
      await jobStore.load();
      await assert.rejects(
        () =>
          jobStore.create({
            projectId: 'proj-1',
            idempotencyKey: 'key-1',
            requestDigest: 'a'.repeat(64),
            mode: 'mutate',
            documentId: 'doc-1',
            sourceArtifactId: 'art_' + '0'.repeat(8) + '-' + '0'.repeat(4) + '-4' + '0'.repeat(3) + '-8' + '0'.repeat(3) + '-' + '0'.repeat(12),
            sourceSha256: 'b'.repeat(64),
            issuePlanId: 'plan-1',
            issuePlanVersion: 1,
            operationDigest: 'c'.repeat(64),
            approvalId: 'appr-1',
          }),
        /simulated-sync-failure/,
      );
      assert.equal(jobStore.isPoisoned(), true);
      await assert.rejects(() => jobStore.reload(), /poisoned/);

      const reconciled = await jobStore.reloadAndReconcile();
      assert.equal(reconciled.clearedPoisoned, true);
      assert.equal(jobStore.isPoisoned(), false);
    });

    const fencePolicy = { mode: 'fenced', token: fenceToken } as const;
    const discovery = new NativeDiscoverySessionStore(discoveryPath, { enabled: true, fencePolicy });
    await withProjectWriterOperation(repo, () => discovery.load());

    const payload = Buffer.from('test-docx-bytes');
    const payloadSha = createHash('sha256').update(payload).digest('hex');
    await withProjectWriterOperation(repo, async () => {
      await mkdir(execInputRoot, { recursive: true, mode: 0o700 });
      const matPath = await materializeExecutionInput(execInputRoot, payload, payloadSha, 'docx', { fencePolicy });
      const st = await stat(matPath);
      assert.equal(st.isFile(), true);
    });

    // Outside active operation scope / after lease release, fence token assertions must fail
    await lease.release();

    await assert.rejects(
      () => new NativeJobStore(jobStoreRoot, { fenceToken }).load(),
      /PROJECT_WRITER|WRITER_FENCE|FENCE|NOT_ACTIVE|RELEASED/i,
    );
    await assert.rejects(
      () => new NativeDiscoverySessionStore(discoveryPath, { enabled: true, fencePolicy }).load(),
      /PROJECT_WRITER|WRITER_FENCE|FENCE|NOT_ACTIVE|RELEASED/i,
    );
    await assert.rejects(
      () => materializeExecutionInput(execInputRoot, payload, payloadSha, 'docx', { fencePolicy }),
      /PROJECT_WRITER|WRITER_FENCE|FENCE|NOT_ACTIVE|RELEASED/i,
    );
    const materializer = new NativeDerivativeMaterializer(
      matRoot,
      { get: async () => null, read: async () => Buffer.alloc(0) },
      { get: async () => null },
      { recordMaterialization: async () => undefined },
      { fencePolicy },
    );
    await assert.rejects(
      () => materializer.materialize('art_00000000-0000-4000-8000-000000000000'),
      /PROJECT_WRITER|WRITER_FENCE|FENCE|NOT_ACTIVE|RELEASED/i,
    );
  } finally {
    await lease.release().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
