import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectRepository } from '../src/server/repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_OUTPUT_LIMITS } from '../src/server/mcp/server.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function connected(repo: ProjectRepository) {
  const server = createFolioWeaveMcpServer(repo);
  const client = new Client({ name: 'authorized-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

async function withRepository(run: (repo: ProjectRepository) => Promise<void>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'folioweave-mcp-test-'));
  let repo: ProjectRepository | undefined;
  try {
    repo = await createLeasedTestProjectRepository(root);
    await run(repo);
  } finally {
    try {
      if (repo) await releaseLeasedTestProjectRepository(repo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

test('MCP exposes only the bounded read-only project tools', async () => withRepository(async (repo) => {
  const { client } = await connected(repo);
  const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['get_project_overview', 'list_projects']);
}));

test('project tools validate arguments and return project-scoped metadata without manuscript text', async () => withRepository(async (repo) => {
  const project = repo.createProject({ name: 'Test', publicationTitle: 'Synthetic' });
  const { client } = await connected(repo);
  const list = await client.callTool({ name: 'list_projects', arguments: {} });
  const items = JSON.parse((list.content as Array<{ text: string }>)[0].text);
  assert.equal(items.length, 1);
  assert.equal(items[0].projectId, project.projectId);
  const overview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  const value = JSON.parse((overview.content as Array<{ text: string }>)[0].text);
  assert.equal(value.project.projectId, project.projectId);
  assert.equal(value.files.length, 0);
  assert.equal(JSON.stringify(value).includes('segments'), false);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: '../' } })).isError, true);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId, extra: true } })).isError, true);
}));

test('unknown tools are rejected by MCP protocol dispatch', async () => withRepository(async (repo) => {
  const { client } = await connected(repo);
  assert.equal((await client.callTool({ name: 'run_command', arguments: { command: 'pwd' } })).isError, true);
}));

test('project and overview arrays succeed at their caps and fail closed above them', async () => withRepository(async (repo) => {
  for (let index = 0; index < MCP_OUTPUT_LIMITS.projects; index++) repo.createProject({ name: `P${index}`, publicationTitle: `Pub${index}` });
  const { client } = await connected(repo);
  const exact = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(exact.isError, undefined);
  assert.equal(JSON.parse((exact.content as Array<{ text: string }>)[0].text).length, MCP_OUTPUT_LIMITS.projects);
  repo.createProject({ name: 'Overflow', publicationTitle: 'Overflow' });
  assert.equal((await client.callTool({ name: 'list_projects', arguments: {} })).isError, true);
}));

test('overview file and plan arrays succeed within caps and byte limit, and fail closed above them', async () => withRepository(async (repo) => {
  const project = repo.createProject({ name: 'Overview', publicationTitle: 'Synthetic' });
  const base = repo.getProjectOverview(project.projectId)!;
  const original = repo.getProjectOverview.bind(repo);
  const fakeFile = { fileId: 'file-12345678', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'parsed', proofKind: 'none', isSampleData: false };
  const fakePlan = {
    planId: 'plan-12345678',
    projectId: project.projectId,
    issueTitle: 'Synthetic Issue',
    issueNumber: '1',
    version: 1,
    status: 'proposed',
    targetPageBudget: 16,
    nativeLayoutVerified: false,
    isSampleData: false,
  };
  const setCounts = (files: number, plans: number) => {
    repo.getProjectOverview = (() => ({ ...base, files: Array(files).fill(fakeFile), issuePlans: Array(plans).fill(fakePlan) })) as typeof repo.getProjectOverview;
  };
  const { client } = await connected(repo);
  // Well within both array limits and 32,768-byte response cap.
  setCounts(50, 20);
  const withinBudget = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(withinBudget.isError, undefined);
  assert.ok(Buffer.byteLength((withinBudget.content as Array<{ text: string }>)[0]!.text, 'utf8') <= MCP_OUTPUT_LIMITS.maxBytes);

  // Within array limits (200 files, 0 plans) but exceeds READ_MAX_BYTES (32,768 bytes).
  setCounts(MCP_OUTPUT_LIMITS.filesPerProject, 0);
  const overBytes = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(overBytes.isError, true);
  assert.equal((overBytes.content as Array<{ text: string }>)[0]!.text, 'Project overview result exceeds byte limit');

  setCounts(MCP_OUTPUT_LIMITS.filesPerProject + 1, 0);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } })).isError, true);
  setCounts(0, MCP_OUTPUT_LIMITS.plansPerProject + 1);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } })).isError, true);
  repo.getProjectOverview = original;
}));

test('list_projects enforces the 32,768-byte response cap with a static redacted error', async () => withRepository(async (repo) => {
  for (let index = 0; index < 80; index++) {
    repo.createProject({
      name: `P${index}-${'n'.repeat(200)}`,
      publicationTitle: `Pub${index}-${'t'.repeat(300)}`,
    });
  }
  const { client } = await connected(repo);
  const result = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(result.isError, true);
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  assert.equal(text, 'Project list result exceeds byte limit');
  assert.equal(text.includes('nnnnnn'), false);
}));

test('oversized and invalid repository output records fail closed with static redacted errors and no uncaught ZodError', async () => withRepository(async (repo) => {
  const { client } = await connected(repo);
  const longSecretName = `SECRET_NAME_${'x'.repeat(250)}`; // > 256 chars
  const project = repo.createProject({ name: longSecretName, publicationTitle: 'Synthetic' });

  const listResult = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listResult.isError, true);
  const listErrorText = (listResult.content as Array<{ text: string }>)[0]!.text;
  assert.equal(listErrorText, 'Project list output failed validation');
  assert.equal(listErrorText.includes('SECRET_NAME_'), false);
  assert.equal(listErrorText.includes('ZodError'), false);

  const overviewLongName = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(overviewLongName.isError, true);
  const overviewLongErrorText = (overviewLongName.content as Array<{ text: string }>)[0]!.text;
  assert.equal(overviewLongErrorText, 'Project overview output failed validation');
  assert.equal(overviewLongErrorText.includes('SECRET_NAME_'), false);
  assert.equal(overviewLongErrorText.includes('ZodError'), false);

  const safeProject = repo.createProject({ name: 'Safe', publicationTitle: 'Safe' });
  const base = repo.getProjectOverview(safeProject.projectId)!;
  const fakeFile = { fileId: 'file-12345678', projectId: safeProject.projectId, kind: 'idml', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'mystery', proofKind: 'none', isSampleData: false };
  repo.getProjectOverview = (() => ({ ...base, files: [fakeFile] })) as unknown as typeof repo.getProjectOverview;
  const invalidOverview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: safeProject.projectId } });
  assert.equal(invalidOverview.isError, true);
  const invalidOverviewText = (invalidOverview.content as Array<{ text: string }>)[0]!.text;
  assert.equal(invalidOverviewText, 'Project overview output failed validation');
  assert.equal(invalidOverviewText.includes('mystery'), false);
}));
