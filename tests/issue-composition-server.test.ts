import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('Composer API creates, downloads, and reopens a real multi-paragraph IDML derivative', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-idml-composition-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic Composer', publicationTitle: 'Synthetic Review' });
  const sourceIdml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const sourceDocx = await buildSyntheticDocxBuffer('plain-article');
  const importedLayout = await repository.ingestBuffer(project.projectId, 'layout.idml', sourceIdml, false);
  const importedManuscript = await repository.ingestBuffer(project.projectId, 'article.docx', sourceDocx, false);
  assert.ok(importedLayout.idmlReport && importedManuscript.article);
  const story = importedLayout.idmlReport.stories.find((item) => item.isActive && item.editSafety === 'safe-editable');
  const paragraphStyle = importedLayout.idmlReport.styles.find((item) => item.kind === 'paragraph');
  assert.ok(story && paragraphStyle);
  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: [{
      articleId: importedManuscript.article!.articleId,
      position: 1,
      sectionLabel: 'Sentetik',
      archetypeCandidates: ['synthetic-source-grounded'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: importedLayout.file.fileId,
      targetStoryId: story.storyId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(root, 'jobs'));
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore,
    jobStore,
    dataRoot: path.join(root, 'runtime'),
    pairingSecret: '',
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));

  const article = importedManuscript.article!;
  const request = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    issuePlanId: plan.planId,
    issuePlanVersion: plan.version,
    sourceIdmlFileId: importedLayout.file.fileId,
    sourceIdmlSha256: importedLayout.file.sha256,
    articleId: article.articleId,
    sourceDocxFileId: importedManuscript.file.fileId,
    sourceDocxSha256: importedManuscript.file.sha256,
    targetStoryId: story.storyId,
    styleMappings: [...new Set(article.segments.map((segment) => segment.role))].map((role) => ({
      editorialRole: role,
      paragraphStyleId: paragraphStyle.styleId,
    })),
    blockAccounting: article.segments.map((segment) => ({
      articleId: article.articleId,
      sourceFileId: article.sourceFileId,
      sourceSha256: article.sourceSha256,
      sourceBlockId: segment.sourceBlockId,
      disposition: 'placed',
      targetStoryId: story.storyId,
    })),
    confirmed: true,
    idempotencyKey: 'composer-e2e-0001',
  };
  const response = await fetch(`${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as {
    composition: { compositionId: string; jobId: string; derivativeArtifactId: string; qcArtifactId: string; derivativeSha256: string; nativeLayoutVerified: false };
    idmlDownloadUrl: string;
    qcDownloadUrl: string;
    job: { state: string; mode: string };
  };
  assert.equal(body.composition.nativeLayoutVerified, false);
  assert.equal(body.job.state, 'succeeded');
  assert.equal(body.job.mode, 'compose-idml');

  const downloaded = await fetch(`${target.baseUrl}${body.idmlDownloadUrl}`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-type') ?? '', /application\/vnd\.adobe\.indesign-idml-package/);
  assert.match(downloaded.headers.get('content-disposition') ?? '', /\.idml/);
  const derivative = Buffer.from(await downloaded.arrayBuffer());
  assert.notDeepEqual(derivative, sourceIdml);
  assert.equal(importedLayout.file.sha256, repository.getFile(importedLayout.file.fileId)?.sha256);
  assert.deepEqual(repository.getFileBuffer(importedLayout.file.fileId), sourceIdml);
  assert.deepEqual(repository.getFileBuffer(importedManuscript.file.fileId), sourceDocx);
  const outputZip = await JSZip.loadAsync(derivative);
  const outputStory = await outputZip.file(story.filePath)!.async('string');
  for (const segment of article.segments) assert.ok(outputStory.includes(segment.text));
  assert.equal((outputStory.match(/<Br\/>/g) ?? []).length, 0);

  const qc = await fetch(`${target.baseUrl}${body.qcDownloadUrl}`);
  assert.equal(qc.status, 200);
  const qcJson = await qc.json() as { targetStoryId: string; sourceBlockPlacementLedger: Array<{ disposition: string }>; nativeCompatibility: string };
  assert.equal(qcJson.targetStoryId, story.storyId);
  assert.equal(qcJson.sourceBlockPlacementLedger.length, article.segments.length);
  assert.equal(qcJson.nativeCompatibility, 'NOT TESTED');

  const reopened = new ProjectRepository(path.join(root, 'projects'));
  await reopened.ensureInitialized();
  assert.equal(reopened.getIssueComposition(body.composition.compositionId)?.derivativeSha256, body.composition.derivativeSha256);
  const recordResponse = await fetch(`${target.baseUrl}/api/compositions/${encodeURIComponent(body.composition.compositionId)}?projectId=${encodeURIComponent(project.projectId)}`);
  assert.equal(recordResponse.status, 200);
  const recordBody = await recordResponse.json() as { composition: { derivativeArtifactId: string }; job: { state: string } };
  assert.equal(recordBody.composition.derivativeArtifactId, body.composition.derivativeArtifactId);
  assert.equal(recordBody.job.state, 'succeeded');
});
