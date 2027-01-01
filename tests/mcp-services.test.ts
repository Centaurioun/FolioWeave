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

test('overview file and plan arrays succeed at caps and fail closed above them', async () => withRepository(async (repo) => {
  const project = repo.createProject({ name: 'Overview', publicationTitle: 'Synthetic' });
  const base = repo.getProjectOverview(project.projectId)!;
  const original = repo.getProjectOverview.bind(repo);
  const fakeFile = { fileId: 'file-12345678', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'parsed', proofKind: 'none', isSampleData: false };
  const fakePlan = base.issuePlans[0];
  const setCounts = (files: number, plans: number) => {
    repo.getProjectOverview = (() => ({ ...base, files: Array(files).fill(fakeFile), issuePlans: Array(plans).fill(fakePlan) })) as typeof repo.getProjectOverview;
  };
  const { client } = await connected(repo);
  setCounts(MCP_OUTPUT_LIMITS.filesPerProject, MCP_OUTPUT_LIMITS.plansPerProject);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } })).isError, undefined);
  setCounts(MCP_OUTPUT_LIMITS.filesPerProject + 1, 0);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } })).isError, true);
  setCounts(0, MCP_OUTPUT_LIMITS.plansPerProject + 1);
  assert.equal((await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } })).isError, true);
  repo.getProjectOverview = original;
}));

test('legacy oversized display metadata is normalized safely while invalid records fail closed', async () => withRepository(async (repo) => {
  const { client } = await connected(repo);
  const originalList = repo.listProjects.bind(repo);
  const originalOverview = repo.getProjectOverview.bind(repo);

  const oversizedName = `a${'😀'.repeat(150)}`;
  const oversizedPublication = `b${'Ş'.repeat(600)}`;
  repo.listProjects = (() => [{
    projectId: 'proj-legacy-1',
    name: oversizedName,
    publicationTitle: oversizedPublication,
    createdAt: new Date().toISOString(),
    isSampleData: false,
  }]) as typeof repo.listProjects;

  const listResult = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listResult.isError, undefined);
  const listed = JSON.parse((listResult.content as Array<{ text: string }>)[0].text) as Array<{
    projectId: string; name: string; publicationTitle: string;
  }>;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.projectId, 'proj-legacy-1');
  assert.ok(listed[0]!.name.length <= 256);
  assert.equal(Buffer.from(listed[0]!.name, 'utf8').toString('utf8'), listed[0]!.name);
  assert.equal(listed[0]!.publicationTitle.length, 512);

  // Invalid structural record (invalid/empty projectId) still fails closed via safeParse without throwing.
  repo.listProjects = (() => [{
    projectId: 'x'.repeat(129),
    name: 'Synthetic',
    publicationTitle: 'Synthetic',
    createdAt: new Date().toISOString(),
    isSampleData: false,
  }]) as typeof repo.listProjects;
  const invalidListResult = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(invalidListResult.isError, true);
  assert.equal((invalidListResult.content as Array<{ text: string }>)[0].text, 'INVALID_PROJECTION');

  repo.listProjects = originalList;
  const project = repo.createProject({ name: 'Safe', publicationTitle: 'Safe' });
  const base = repo.getProjectOverview(project.projectId)!;

  // Legacy oversized overview metadata stays available and preserves exact IDs.
  const oversizedPlan = {
    ...base.issuePlans[0]!,
    issueTitle: `c${'😀'.repeat(300)}`,
    issueNumber: '9'.repeat(64),
  };
  repo.getProjectOverview = (() => ({
    ...base,
    project: {
      ...base.project,
      name: oversizedName,
      publicationTitle: oversizedPublication,
    },
    issuePlans: [oversizedPlan],
  })) as typeof repo.getProjectOverview;
  const overviewResult = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(overviewResult.isError, undefined);
  const overview = JSON.parse((overviewResult.content as Array<{ text: string }>)[0].text) as {
    project: { projectId: string; name: string; publicationTitle: string };
    issuePlans: Array<{ planId: string; issueTitle: string; issueNumber: string }>;
  };
  assert.equal(overview.project.projectId, project.projectId);
  assert.ok(overview.project.name.length <= 256);
  assert.equal(Buffer.from(overview.project.name, 'utf8').toString('utf8'), overview.project.name);
  assert.equal(overview.project.publicationTitle.length, 512);
  assert.equal(overview.issuePlans[0]!.planId, oversizedPlan.planId);
  assert.ok(overview.issuePlans[0]!.issueTitle.length <= 512);
  assert.equal(Buffer.from(overview.issuePlans[0]!.issueTitle, 'utf8').toString('utf8'), overview.issuePlans[0]!.issueTitle);
  assert.equal(overview.issuePlans[0]!.issueNumber.length, 32);

  // Invalid file status still fails closed with structured isError.
  const fakeFile = { fileId: 'file-12345678', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'mystery', proofKind: 'none', isSampleData: false };
  repo.getProjectOverview = (() => ({ ...base, files: [fakeFile] })) as unknown as typeof repo.getProjectOverview;
  const badOverview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(badOverview.isError, true);
  assert.equal((badOverview.content as Array<{ text: string }>)[0].text, 'INVALID_PROJECTION');
  repo.getProjectOverview = originalOverview;
}));

test('oversized repository outputs exceeding byte caps fail closed with RESULT_TOO_LARGE', async () => withRepository(async (repo) => {
  const { client } = await connected(repo);
  const originalList = repo.listProjects.bind(repo);
  const originalOverview = repo.getProjectOverview.bind(repo);

  // Byte cap enforcement on list_projects (> maxListBytes with <= 100 projects)
  repo.listProjects = (() =>
    Array.from({ length: 80 }, (_, idx) => ({
      projectId: `proj-${idx}`,
      name: 'N'.repeat(200),
      publicationTitle: 'T'.repeat(400),
      createdAt: '2026-12-30T00:00:00.000Z',
      isSampleData: false,
    }))
  ) as typeof repo.listProjects;
  const oversizedList = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(oversizedList.isError, true);
  assert.equal((oversizedList.content as Array<{ text: string }>)[0].text, 'RESULT_TOO_LARGE');

  repo.listProjects = originalList;
  const project = repo.createProject({ name: 'Safe', publicationTitle: 'Safe' });
  const base = originalOverview(project.projectId)!;

  // Byte cap enforcement on get_project_overview (> maxOverviewBytes within array limits)
  const validLongPlan = {
    ...base.issuePlans[0]!,
    issueTitle: 'I'.repeat(500),
  };
  const validFile = { fileId: 'file-12345678', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'parsed', proofKind: 'none', isSampleData: false };
  repo.getProjectOverview = (() => ({
    ...base,
    files: Array(MCP_OUTPUT_LIMITS.filesPerProject).fill(validFile),
    issuePlans: Array(MCP_OUTPUT_LIMITS.plansPerProject).fill(validLongPlan),
  })) as typeof repo.getProjectOverview;
  const oversizedOverview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(oversizedOverview.isError, true);
  assert.equal((oversizedOverview.content as Array<{ text: string }>)[0].text, 'RESULT_TOO_LARGE');

  repo.getProjectOverview = originalOverview;
}));
