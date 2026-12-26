import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { VersionedIssuePlanSchema } from '../packages/contracts/src/issue-plan.ts';

test('structural plan confirmation works unpaired while native mutation remains gated', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-r60-trail-'));
  const repository = await createLeasedTestProjectRepository(root);
  const app = await createAppServer({ projectRepository: repository, dataRoot: root, pairingSecret: '' });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const project = repository.listProjects()[0]!;
    const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
    const file = snapshot.files.find((item) => item.kind === 'idml')!;
    const report = snapshot.idmlReports[file.fileId]!;
    const plan = snapshot.issuePlans[0]!;
    const article = plan.articles.find((item) =>
      item.targetIssueFileId === file.fileId && item.targetStoryId &&
      report.stories.some((story) => story.storyId === item.targetStoryId && story.isActive && story.editSafety === 'safe-editable')
    )!;
    assert.ok(article);
    const localToken = String(app.locals.localApiToken);
    const patch = await fetch(`${origin}/api/issue-plans/${plan.planId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
      body: JSON.stringify({ expectedVersion: plan.version, articles: plan.articles.map((item) =>
        item.articleId === article.articleId ? { ...item, bindingStatus: 'confirmed' } : item) }),
    });
    assert.equal(patch.status, 200);
    const updated = (await patch.json() as { plan: typeof plan }).plan;
    assert.equal(updated.version, plan.version + 1);
    assert.equal(updated.articles.find((item) => item.articleId === article.articleId)?.bindingStatus, 'confirmed');
    assert.equal(updated.nativeLayoutVerified, false);
    const validation = await fetch(`${origin}/api/operations/validate`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-FolioWeave-Local-Token': localToken },
      body: JSON.stringify({ fileId: file.fileId, planId: plan.planId, expectedVersion: updated.version,
        operation: { schemaVersion: SCHEMA_VERSION, operationId: 'r60-unpaired',
          documentFingerprint: report.documentFingerprint, operation: 'replace_story_content',
          target: { storyId: article.targetStoryId }, sourceArticleId: article.articleId,
          bindingState: 'confirmed', preconditions: [], preserve: [], requiresApproval: false } }),
    });
    assert.equal(validation.status, 422);
    const refused = await validation.json() as { valid: boolean; nativeMutationEnabled: boolean; authorizationStatus: string };
    assert.equal(refused.valid, false);
    assert.equal(refused.nativeMutationEnabled, false);
    assert.equal(refused.authorizationStatus, 'approval-required');

    const member = updated.articles[0]!;
    const constrained = { ...updated,
      sectionConstraints: [{ sectionId: 'r60-section', sectionLabel: member.sectionLabel }],
      articles: [{ ...member, sectionId: 'r60-section' }],
    };
    assert.equal(VersionedIssuePlanSchema.safeParse(constrained).success, true);
    const missingId = VersionedIssuePlanSchema.safeParse({ ...constrained, articles: [{ ...member, sectionId: undefined }] });
    assert.equal(missingId.success, false);
    if (!missingId.success) {
      assert.ok(missingId.error.issues.some((issue) => issue.message === 'SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL'));
      assert.ok(missingId.error.issues.some((issue) => issue.message === 'SECTION_WITHOUT_MEMBERS'));
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(root, { recursive: true, force: true });
  }
});
