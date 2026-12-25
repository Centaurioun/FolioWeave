import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  computeDesignDnaConstraintBundleSha256,
  toOfflinePlanningLibrary,
  validateDesignDnaConstraintBundle,
} from '../packages/design-dna/src/planning-compat.ts';
import {
  isVerifiedRealProvenance,
  LiveDesignDnaAdapter,
} from '../packages/issue-planner/src/design-dna-adapter.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('ingestBuffer populates measured DesignProfile fields and candidate rules on real user projects without mutating immutable source bytes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-dna-extract-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repoPath = path.join(root, 'projects');
  const repository = new ProjectRepository(repoPath);
  await repository.ensureInitialized();

  const project = repository.createProject({
    name: 'Gerçek Dergi Arşivi',
    publicationTitle: 'Kıyı ve Mimarlık',
  });

  const beforeSnap = repository.getWorkspaceSnapshot(project.projectId);
  assert.ok(beforeSnap);
  assert.equal(beforeSnap.designProfile.isSampleData, false);
  assert.equal(beforeSnap.designProfile.pageDimensionsMm, null);
  assert.equal(beforeSnap.designProfile.globalTokens.primaryBodySizePt, null);
  assert.equal(beforeSnap.designProfile.globalTokens.primaryLeadingPt, null);
  assert.deepEqual(beforeSnap.designProfile.globalTokens.fontFamilies, []);
  assert.deepEqual(beforeSnap.designProfile.rules, []);

  const idmlBuffer = await buildSyntheticIdmlBuffer('minimal-valid');
  const originalSha256 = crypto.createHash('sha256').update(idmlBuffer).digest('hex');

  const ingested = await repository.ingestBuffer(
    project.projectId,
    'sayi01_kapak.idml',
    idmlBuffer,
    false
  );
  assert.ok(ingested.idmlReport);

  // Verify immutable source bytes were not mutated
  const storedBytes = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(storedBytes);
  assert.equal(Buffer.compare(storedBytes, idmlBuffer), 0);
  assert.equal(
    crypto.createHash('sha256').update(storedBytes).digest('hex'),
    originalSha256
  );

  // Verify DesignProfile is populated with real measured values
  const afterSnap = repository.getWorkspaceSnapshot(project.projectId);
  assert.ok(afterSnap);
  const profile = afterSnap.designProfile;
  assert.equal(profile.isSampleData, false);
  assert.equal(profile.issueLineageCount, 1);
  assert.deepEqual(profile.pageDimensionsMm, { width: 210, height: 297 });
  assert.equal(profile.globalTokens.primaryBodySizePt, 9.5);
  assert.equal(profile.globalTokens.primaryLeadingPt, 13.5);
  assert.ok(profile.globalTokens.fontFamilies.includes('Source Serif 4'));
  assert.ok(profile.globalTokens.fontFamilies.includes('Fraunces'));
  assert.ok(profile.globalTokens.columnGrid.includes('1 sütun'));
  assert.ok(profile.rules.length >= 2);

  // Verify no auto-approval and no fabricated confidence, with SHA-256 provenance retained
  for (const rule of profile.rules) {
    assert.equal(rule.status, 'inferred-candidate');
    assert.equal(rule.confidence, null);
    assert.ok(
      rule.sourceReferences.some((ref) => ref.includes(originalSha256)),
      `Rule ${rule.ruleId} must retain source SHA-256 reference`
    );
  }

  // Verify persisted extracted DesignProfile survives restart
  const reloaded = new ProjectRepository(repoPath);
  await reloaded.ensureInitialized();
  const reloadedSnap = reloaded.getWorkspaceSnapshot(project.projectId);
  assert.ok(reloadedSnap);
  assert.deepEqual(reloadedSnap.designProfile.pageDimensionsMm, { width: 210, height: 297 });
  assert.equal(reloadedSnap.designProfile.globalTokens.primaryBodySizePt, 9.5);
  assert.equal(reloadedSnap.designProfile.globalTokens.primaryLeadingPt, 13.5);
  assert.equal(reloadedSnap.designProfile.isSampleData, false);
  assert.equal(reloadedSnap.designProfile.rules.length, profile.rules.length);
});

test('GET /api/projects/:projectId/design-dna/bundle returns a Zod-validated SHA-256-sealed bundle with calibratedNativeMeasurement=false and fails closed on missing IDML', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-dna-bundle-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();

  const project = repository.createProject({
    name: 'Bundle Export Test',
    publicationTitle: 'Mizan İnceleme',
  });

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: root,
  });
  const { server, baseUrl } = await listen(app);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Unknown project -> 404
  const unknownRes = await fetch(`${baseUrl}/api/projects/proj-does-not-exist/design-dna/bundle`);
  assert.equal(unknownRes.status, 404);

  // Project with no valid IDML -> 404
  const emptyRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/bundle`);
  assert.equal(emptyRes.status, 404);
  const emptyPayload = (await emptyRes.json()) as { error?: string };
  assert.equal(emptyPayload.error, 'DESIGN_DNA_BUNDLE_UNAVAILABLE');

  // Upload a valid IDML file and fetch the read-only bundle
  const idmlBuffer = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await repository.ingestBuffer(
    project.projectId,
    'sayi02_forma.idml',
    idmlBuffer,
    false
  );
  assert.ok(ingested.idmlReport);

  const bundleRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna/bundle`);
  assert.equal(bundleRes.status, 200);
  const rawBundle = await bundleRes.json();

  const validation = validateDesignDnaConstraintBundle(rawBundle);
  assert.equal(validation.valid, true);
  if (!validation.valid) return;

  const bundle = validation.bundle;
  assert.equal(bundle.calibratedNativeMeasurement, false);
  assert.equal(bundle.corpusOrigin, 'real-held-out');
  assert.equal(bundle.calibrationStatus, 'uncalibrated-real-held-out');
  assert.equal(bundle.heldOutCalibrationEvidence, undefined);
  assert.deepEqual(bundle.sourceCorpusHashes, [ingested.file.sha256]);
  assert.ok(bundle.archetypes.length >= 1);
  assert.ok(bundle.rules.length >= 1);

  // Verify contentSha256 seal matches recomputed body hash
  const { contentSha256, ...body } = bundle;
  assert.equal(contentSha256, computeDesignDnaConstraintBundleSha256(body));

  // Verify every extracted archetype and rule remains unapproved & uncalibrated
  for (const arch of bundle.archetypes) {
    assert.equal(arch.status, 'inferred-candidate');
    assert.equal(arch.provenance.reviewLifecycleStatus, 'inferred');
    assert.equal(arch.provenance.sourceSha256, ingested.file.sha256);
  }
  for (const rule of bundle.rules) {
    assert.equal(rule.status, 'inferred-candidate');
    assert.equal(rule.confidenceAvailability, 'uncalibrated');
    assert.equal(rule.provenance.reviewLifecycleStatus, 'inferred');
    assert.equal(rule.provenance.sourceSha256, ingested.file.sha256);
  }
});

test('LiveDesignDnaAdapter.retrieveArchetypes invokes library.queryArchetypes on populated toOfflinePlanningLibrary projections and fails closed on inferred-candidate archetypes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-dna-adapter-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();

  const project = repository.createProject({
    name: 'Adapter Query Test',
    publicationTitle: 'Tasarım Arşivi',
  });
  await repository.ingestBuffer(
    project.projectId,
    'sayi03.idml',
    await buildSyntheticIdmlBuffer('minimal-valid'),
    false
  );

  const bundle = repository.buildProjectDesignDnaBundle(project.projectId);
  assert.ok(bundle);

  const projection = toOfflinePlanningLibrary(bundle);
  assert.ok(projection.archetypes.length > 0, 'Projection must contain populated archetypes');

  let queryArchetypesCalls = 0;
  const spiedProjection = {
    ...projection,
    queryArchetypes: (request: unknown) => {
      queryArchetypesCalls += 1;
      return projection.queryArchetypes(request);
    },
  };

  const adapter = new LiveDesignDnaAdapter(spiedProjection);
  const result = adapter.retrieveArchetypes(
    bundle.designEraId,
    'column',
    {
      wordCount: 500,
      characterCount: 3000,
      paragraphCount: 8,
      imageCount: 0,
      tableCount: 0,
      footnoteCount: 0,
      hasSubtitle: false,
      hasByline: false,
      pullquoteCount: 0,
      referenceCount: 0,
    },
    { minimumAffinityThreshold: 0 }
  );

  assert.equal(
    queryArchetypesCalls,
    1,
    'LiveDesignDnaAdapter.retrieveArchetypes must invoke library.queryArchetypes even when archetypeMap is populated'
  );
  assert.equal(result.status, 'no-match');
  assert.deepEqual(result.recommendations, []);
  assert.ok(
    result.diagnosticReasons.some((reason) => reason.code === 'HARD_CONSTRAINT_VIOLATION'),
    'Unapproved inferred-candidate archetypes must fail closed in evaluateHardConstraints'
  );

  // Offline fail-closed provenance invariant remains intact
  assert.equal(
    isVerifiedRealProvenance(
      {
        issueId: 'issue-1',
        sourceSha256: bundle.sourceCorpusHashes[0],
        reviewLifecycleStatus: 'approved',
      },
      'approved'
    ),
    false
  );
});
