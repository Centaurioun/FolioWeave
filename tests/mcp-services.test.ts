import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectRepository } from '../src/server/repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

async function connected(repo: ProjectRepository) {
  const server = createFolioWeaveMcpServer(repo);
  const client = new Client({ name: 'authorized-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

test('MCP exposes only the bounded read-only project tools', async () => {
  const repo = new ProjectRepository('/tmp/folioweave-mcp-test');
  const { client } = await connected(repo);
  const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['get_project_overview', 'list_projects']);
});

test('project tools validate arguments and return project-scoped metadata without manuscript text', async () => {
  const repo = new ProjectRepository('/tmp/folioweave-mcp-test');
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
});

test('unknown tools are rejected by MCP protocol dispatch', async () => {
  const { client } = await connected(new ProjectRepository('/tmp/folioweave-mcp-test'));
  assert.equal((await client.callTool({ name: 'run_command', arguments: { command: 'pwd' } })).isError, true);
});
