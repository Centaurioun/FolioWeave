import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/index.ts';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('production API creates and serves a persistent source-preserving package and rejects cross-origin mutation', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-production-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Production API', publicationTitle: 'Local Journal' });
  const layoutBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const layout = await repository.ingestBuffer(project.projectId, 'layout.idml', layoutBytes, false);
  const manuscript = await repository.ingestBuffer(project.projectId, 'essay.docx', docxBytes, false);
  assert.ok(layout.idmlReport && manuscript.article);
  const activeStory = layout.idmlReport.stories.find((story) => story.isActive && story.editSafety !== 'unsupported-read-only');
  assert.ok(activeStory);
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan({
    ...plan,
    articles: [{
      articleId: manuscript.article.articleId,
      position: 1,
      sectionLabel: 'Features',
      archetypeCandidates: ['unassigned-archetype'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
      targetIssueFileId: layout.file.fileId,
      targetStoryId: activeStory.storyId,
      bindingStatus: 'confirmed',
      locked: false,
      reviewRequired: false,
    }],
    status: 'approved',
    version: plan.version + 1,
    updatedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
  });

  const app = await createAppServer({ projectRepository: repository, dataRoot });
  const target = await listen(app);
  const localToken = String(app.locals.localApiToken);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((error) => error ? reject(error) : resolve())));

  const blocked = await fetch(`${target.baseUrl}/api/projects`, {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
    body: JSON.stringify({ name: 'Attack', publicationTitle: 'Attack' }),
  });
  assert.equal(blocked.status, 403);

  const generated = await fetch(`${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/production-output`, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
    body: JSON.stringify({ projectId: project.projectId, layoutFileId: layout.file.fileId, idempotencyKey: 'production-output-1' }),
  });
  assert.equal(generated.status, 201, await generated.clone().text());
  const body = await generated.json() as { artifacts: Array<{ fileId: string; validationStatus: string; sha256: string }>; warnings: string[] };
  assert.equal(body.artifacts.length, 1);
  assert.equal(body.artifacts[0]?.validationStatus, 'structural');
  assert.match(body.artifacts[0]?.sha256 ?? '', /^[a-f0-9]{64}$/);

  const downloaded = await fetch(`${target.baseUrl}/api/artifacts/${encodeURIComponent(body.artifacts[0]!.fileId)}/download`, {
    headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin', 'X-FolioWeave-Local-Token': localToken },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('x-artifact-sha256'), body.artifacts[0]?.sha256);
  const bytes = Buffer.from(await downloaded.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.ok(body.warnings.some((warning) => /InDesign/.test(warning)));

  const otherProject = repository.createProject({ name: 'Another project', publicationTitle: 'Other Journal' });
  const collision = await fetch(`${target.baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
    body: JSON.stringify({ planId: plan.planId, projectId: otherProject.projectId, issueTitle: 'Collision', issueNumber: '1', targetPageBudget: 20, articles: [] }),
  });
  assert.equal(collision.status, 409);
  assert.equal(repository.getIssuePlan(plan.planId)?.projectId, project.projectId);

  const render = await fetch(`${target.baseUrl}/api/render-jobs`, {
    method: 'POST',
    headers: { Origin: target.baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
    body: JSON.stringify({ adapterId: 'dry-run-structural-validator', projectId: project.projectId, issuePlanId: plan.planId, sourceFileId: layout.file.fileId, idempotencyKey: 'render-report-1' }),
  });
  assert.equal(render.status, 201);
  const reportBody = await render.json() as { artifacts: Array<{ fileId: string }> };
  const reportDownload = await fetch(`${target.baseUrl}/api/artifacts/${encodeURIComponent(reportBody.artifacts[0]!.fileId)}/download`, {
    headers: { Origin: target.baseUrl, 'Sec-Fetch-Site': 'same-origin', 'X-FolioWeave-Local-Token': localToken },
  });
  assert.equal(reportDownload.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(reportDownload.headers.get('content-disposition') ?? '', /\.json/);
});
