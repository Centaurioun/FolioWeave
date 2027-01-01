import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { buildSampleSourceProofPdfBuffer, buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import { registerJointPlanning } from '../src/server/mcp/joint-planning.ts';
import { evaluateConfiguredSchedule, evaluateJointIssuePlan } from '../src/server/production/joint-planner.ts';
import { PagePolicy, planPages } from '../src/server/production/pages.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function plan(): VersionedIssuePlan {
  return {
    schemaVersion: '1.0.0', planId: 'p32', projectId: 'project', publicationId: 'pub',
    issueTitle: 'Sentetik', issueNumber: '1', version: 1, updatedAt: '2026-12-01T00:00:00.000Z',
    createdBy: 'user-authored', nativeLayoutVerified: false, isSampleData: false, status: 'proposed',
    targetPageBudget: 10,
    articles: ['a', 'b'].map((sectionId, i) => ({
      articleId: sectionId, sectionId, sectionLabel: sectionId, position: i + 1,
      estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
      archetypeCandidates: ['unassigned-archetype'], locked: false, reviewRequired: false,
      bindingStatus: 'unassigned',
    })),
    sectionConstraints: [
      { sectionId: 'a', sectionLabel: 'a', orderIndex: 0, startPageParity: 'recto', fixedPageCount: 3 },
      { sectionId: 'b', sectionLabel: 'b', orderIndex: 1, startPageParity: 'verso', minPageBudget: 2 },
    ],
  };
}

test('section floors and reservations consume distinct budget, including trailing fixed pages', () => {
  const policy = PagePolicy.parse({ reservedPages: [4, 10], scenario: 'compact' });
  const result = planPages(plan(), policy);
  assert.equal(result.complete, true);
  assert.deepEqual(result.placements.map(row => [row.start, row.end]), [[1, 1], [6, 6]]);
  assert.equal(result.cost.unassignedNonReserved, 3);
  assert.equal(result.sectionPaddingPages, 3);
  assert.equal(result.lastCommittedPage, 10);
  const over = planPages({ ...plan(), targetPageBudget: 6 }, { ...policy, reservedPages: [4, 6] });
  assert.equal(over.complete, false);
  assert.equal(over.cost.minimumShortfall, 1);
  assert.equal(over.sectionPaddingPages, null);
});

test('duplicate selected article, discontinuous positions and pinned opening contradictions never fit', () => {
  for (const change of [{ articleId: 'a' }, { position: 3 }]) {
    const p = plan();
    Object.assign(p.articles[1]!, change);
    assert.equal(planPages(p, PagePolicy.parse({})).complete, false);
  }
  const result = planPages(plan(), PagePolicy.parse({
    fixedStarts: [{ position: 1, page: 2 }], reservedPages: [2],
  }));
  assert.equal(result.complete, false);
  assert.match(result.conflicts[0]!.conflictingRules!.join(' '), /startPageParity=recto/);
  assert.match(result.conflicts[0]!.conflictingRules!.join(' '), /reserved.*2/);
  assert.ok(result.conflicts[0]!.suggestedResolution);
});

async function fixture(t: TestContext, count = 2) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-p32-')));
  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
    await rm(root, { force: true, recursive: true });
  });
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'Joint', publicationTitle: 'Synthetic' });
  const saved = { ...plan(), projectId, targetPageBudget: count + 8 };
  const bytes = await buildSyntheticDocxBuffer('plain-article');
  for (let i = 0; i < count; i++) {
    const { article } = await repo.ingestBuffer(projectId, `source-${i}.docx`, bytes, false);
    if (i >= 2) saved.articles.push({ ...saved.articles[0]!, position: i + 1, sectionId: undefined, sectionLabel: 'extra' });
    saved.articles[i]!.articleId = article!.articleId;
    saved.articles[i]!.notes = 'DO_NOT_SEND_NOTES';
  }
  repo.saveIssuePlan(saved);
  const { file } = await repo.ingestBuffer(projectId, 'private-cover.pdf', buildSampleSourceProofPdfBuffer(), false);
  const cover = { page: saved.targetPageBudget, fileId: file.fileId, sourceSha256: file.sha256, role: 'cover' as const };
  const key = { projectId, planId: saved.planId, expectedVersion: saved.version };
  const constraints = { reservedPages: [4, cover.page], fixedPageAssets: [cover, { ...cover, role: 'advertisement' as const, page: 4 }] };
  return { root, repo, key, saved, constraints, cover };
}

test('each hypothetical continuation stops at its next hard boundary, and stale fixed PDFs block a configured run', async t => {
  const { repo, key, saved, constraints, cover } = await fixture(t);
  const { projectId, ...selection } = key;
  const before = structuredClone(repo.getIssuePlan(saved.planId));
  const evaluation = evaluateJointIssuePlan(repo, projectId, { ...selection, ...constraints });
  assert.equal(evaluation.reservedPageCount, 2);
  assert.equal(evaluation.coverPageCount, 1);
  assert.equal(evaluation.advertisementPageCount, 1);
  assert.deepEqual(evaluation.alternatives.map(alt => alt.articleDemand), [2, 4, 6]);
  assert.deepEqual(evaluation.alternatives.map(alt => alt.placements.map(p => p.continuationRoomPages)), [[2, 3], [1, 2], [0, 1]]);
  assert.ok(evaluation.alternatives.every(alt => alt.spreadCount === 5));
  assert.equal(evaluation.recommendedScenario, 'conservative');
  const stale = PagePolicy.parse({ ...constraints, fixedPageAssets: [{ ...cover, sourceSha256: 'a'.repeat(64) }] });
  assert.equal(evaluateConfiguredSchedule(repo, key, stale).conflicts[0]!.code, 'FIXED_PAGE_SOURCE_CHANGED');
  const invalid = PagePolicy.parse({ ...constraints, fixedPageAssets: [cover, cover] });
  assert.equal(evaluateConfiguredSchedule(repo, key, invalid).complete, false);
  assert.deepEqual(repo.getIssuePlan(saved.planId), before);
});

async function jointClient(t: TestContext, repo: Awaited<ReturnType<typeof fixture>>['repo']) {
  const server = new McpServer({ name: 'p32-test', version: '1' });
  registerJointPlanning(server, async () => repo);
  const client = new Client({ name: 'p32-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const [tool] = (await client.listTools()).tools;
  assert.equal(tool!.name, 'evaluate_joint_issue_plan');
  assert.equal(tool!.annotations!.readOnlyHint, true);
  return async (args: Record<string, unknown>, error = false) => {
    const reply = await client.callTool({ name: tool!.name, arguments: args });
    const text = (reply.content as { text: string }[])[0]!.text;
    assert.equal(Boolean(reply.isError), error, text);
    assert.ok(Buffer.byteLength(text) < 24576);
    assert.doesNotMatch(text, /İstanbul kıyısında|DO_NOT_SEND_NOTES|private-cover|savedSchedule|articleId/);
    return JSON.parse(text);
  };
}

test('MCP paginates every position exactly once, hashes policy, and does not auto-apply a cheaper scenario', async t => {
  const { repo, key, constraints } = await fixture(t, 13);
  const call = await jointClient(t, repo);
  const input = { ...key, ...constraints };
  const first = await call(input);
  assert.deepEqual(await call(input), first);
  assert.equal(first.recommendedScenario, 'compact');
  assert.equal(first.nativeLayoutVerified, false);
  assert.equal(first.publicationApproved, false);
  assert.equal(first.evidence, 'heuristic-unmeasured');
  const secondInput = { ...input, offset: first.nextOffset, expectedSnapshot: first.snapshot };
  const second = await call(secondInput);
  assert.equal(second.nextOffset, null);
  assert.deepEqual([...first.items, ...second.items].map(item => item.compact.position), Array.from({ length: 13 }, (_, i) => i + 1));
  assert.equal(await call({ ...secondInput, reservedPages: [3, 4, 21] }, true), 'RESTART_PAGINATION');
  assert.equal(await call({ ...input, offset: 1 }, true), 'RESTART_PAGINATION');
  assert.equal(await call({ ...input, expectedVersion: 2 }, true), 'STALE_PLAN_VERSION');
  assert.equal(await call({ ...input, expectedDesignDnaBundleSha256: '0'.repeat(64) }, true), 'DESIGN_DNA_BUNDLE_STALE');
  const configured = evaluateConfiguredSchedule(repo, key, PagePolicy.parse(constraints));
  assert.equal(configured.complete, false);
  assert.equal(configured.recommendedScenario, 'compact');
  const impossible = await call({ ...input, fixedStarts: [{ position: 1, page: 4 }] });
  assert.equal(impossible.recommendedScenario, null);
  assert.match(impossible.alternatives[0].conflicts[0].conflictingRules.join(' '), /startPageParity=recto/);
  assert.ok(impossible.alternatives[0].conflicts[0].suggestedResolution);
});

test('issue joint-plan reads the same snapshot and projection through the CLI in manual mode', async t => {
  const { root, repo, key, constraints } = await fixture(t);
  const app = await createAppServer({ dataRoot: root, projectRepository: repo, localMode: 'manual' });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>(resolve => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: root,
    repository: repo,
    port,
    agentProposalsEnabled: app.locals.agentProposalsEnabled === true,
    proposalSessionToken: app.locals.proposalSessionToken as string | undefined,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  });
  const call = await jointClient(t, repo);
  const input = { ...key, ...constraints };
  const expected = await call(input);
  const output = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', 'issue', 'joint-plan', '-'], {
      env: { PATH: process.env.PATH, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'manual' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify(input));
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 30_000);
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  assert.equal(output.status, 0, output.stderr + output.stdout);
  assert.deepEqual(JSON.parse(output.stdout), { ok: true, tool: 'evaluate_joint_issue_plan', data: expected });
});
