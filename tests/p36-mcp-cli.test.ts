import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { build } from 'esbuild';
import { announceDraftWriter, loadProposal, proposalStatus } from '../src/server/agent-proposal-store.ts';
import { startHostMcpIpc } from '../src/server/mcp/host-ipc.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { automaticDraftMode, executeStandaloneAutoDraft } from '../src/server/mcp/standalone-auto-writer.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function runAsync(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 20_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

async function openReadOnlyRepo(root: string): Promise<ProjectRepository> {
  const repo = new ProjectRepository(join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await repo.ensureInitialized();
  return repo;
}

async function startHostForEnv(
  t: test.TestContext,
  root: string,
  options: Record<string, string>,
  socketPath?: string,
) {
  const proposalsEnabled = options.FOLIOWEAVE_AGENT_PROPOSALS === '1'
    ? true
    : options.FOLIOWEAVE_AGENT_PROPOSALS !== undefined
      ? false
      : await automaticDraftMode(root, options);
  const hostIpc = await startHostMcpIpc({
    dataRoot: root,
    repository: await openReadOnlyRepo(root),
    readRepository: () => openReadOnlyRepo(root),
    agentProposalsEnabled: proposalsEnabled,
    inboxDir: options.FOLIOWEAVE_INBOX_DIR,
    env: options,
    ...(socketPath ? { socketPath } : {}),
  });
  t.after(() => hostIpc.close());
  return { hostIpc, proposalsEnabled };
}

async function workspace(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-p36-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writer = await createLeasedTestProjectRepository(root);
  await writer.ensureInitialized();
  await releaseLeasedTestProjectRepository(writer);
  return root;
}

async function connect(
  t: test.TestContext,
  root: string,
  options: Record<string, string>,
  isolatedSocket = false,
) {
  const socketPath = isolatedSocket ? join(root, `mcp-${randomUUID().slice(0, 8)}.sock`) : undefined;
  const { hostIpc, proposalsEnabled } = await startHostForEnv(t, root, options, socketPath);
  const [local, transport] = InMemoryTransport.createLinkedPair();
  const grant = proposalsEnabled ? hostIpc.descriptor.proposals! : hostIpc.descriptor.readOnly;
  const env: Record<string, string> = {
    FOLIOWEAVE_DATA_DIR: root,
    ...options,
    ...(isolatedSocket
      ? {
          FW_READ_IPC_CONFIG: JSON.stringify({
            socketPath: hostIpc.socketPath,
            binding: hostIpc.binding,
            sessionId: grant.sessionId,
            secret: grant.secret,
          }),
        }
      : {}),
  };
  const session = await startStdioMcpServer({ env, transport });
  const client = new Client({ name: 'p36-test', version: '1.0' });
  await client.connect(local);
  t.after(async () => {
    await client.close();
    await session.close();
  });
  return client;
}

async function listAllTools(client: Client) {
  const tools = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0].text;
  assert.ok(!result.isError, name + ' ' + text);
  assert.ok(Buffer.byteLength(text) <= 24 * 1024);
  return JSON.parse(text);
}

const auto = { FOLIOWEAVE_LOCAL_MODE: 'auto' };

test('installed folioweave symlink enters the bundled CLI, including help and invalid-command errors', async t => {
  const root = await workspace(t);
  const target = join(root, 'folioweave.js');
  const alias = join(root, 'folioweave');
  await build({ entryPoints: ['tools/folioweave.ts'], bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile: target });
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir');
  await symlink(target, alias);
  const inbox = await realpath(await mkdtemp(join(tmpdir(), 'fw-p36-inbox-')));
  t.after(() => rm(inbox, { recursive: true, force: true }));
  const env = { ...auto, FOLIOWEAVE_INBOX_DIR: inbox };
  const run = (...args: string[]) => runAsync(process.execPath, [alias, ...args], {
    env: { PATH: process.env.PATH, FOLIOWEAVE_DATA_DIR: root, ...env },
  });
  const help = await run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout, 'symlink must run the CLI');
  assert.ok(JSON.parse(help.stdout).usage.includes('folioweave tools'));
  const invalid = await run('invalid-command');
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).code, 'INVALID_COMMAND');

  const client = await connect(t, root, env);
  const names = (await listAllTools(client)).map(tool => tool.name);
  const result = await run('tools');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { tools, commands } = JSON.parse(result.stdout);
  const { aliases } = JSON.parse(help.stdout);
  assert.deepEqual(new Set(tools), new Set(names));
  assert.deepEqual(new Set(commands.map((cmd: string) => aliases[cmd])), new Set(names));
  for (const [command, tool] of Object.entries({
    'issue joint-plan': 'evaluate_joint_issue_plan',
    'publication profile': 'inspect_publication_profile',
    'publication export': 'export_publication_profile',
    'publication import': 'import_publication_profile',
  })) {
    assert.ok(commands.includes(command));
    assert.equal(aliases[command], tool);
  }
});

test('an automatic client cannot apply a manual proposal by replaying its UUID', async t => {
  const root = await workspace(t);
  const manual = await connect(t, root, { FOLIOWEAVE_LOCAL_MODE: 'manual', FOLIOWEAVE_AGENT_PROPOSALS: '1' }, true);
  const automatic = await connect(t, root, auto, true);
  const proposal = { requestKey: randomUUID(), name: 'Manual test', publicationTitle: 'Synthetic' };
  const first = await call(manual, 'propose_project', proposal);
  assert.equal(first.state, 'pending');
  const replay = await call(automatic, 'propose_project', proposal);
  assert.equal(replay.requestId, first.requestId);
  assert.equal(replay.state, 'pending');
  assert.equal(replay.requiresPairedEditor, true);
  assert.equal((await loadProposal(root, first.requestId)).manualOnly, true);
  assert.equal((await executeStandaloneAutoDraft(root, first.requestId, auto))?.state, 'pending');
  assert.equal((await proposalStatus(root, first.requestId)).state, 'pending');
  assert.equal((await call(manual, 'next_issue_step')).step, 'await-editor');
  const resumed = await call(automatic, 'next_issue_step');
  assert.equal(resumed.step, 'reconcile-creation');
  assert.equal(resumed.automaticRetry, false);
  assert.equal(resumed.publications, 0);
});

test('a running automatic writer cannot override manual selection or a pairing secret', async t => {
  const root = await workspace(t);
  const remove = await announceDraftWriter(root, { fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' } });
  t.after(remove);
  for (const selection of [
    { FOLIOWEAVE_LOCAL_MODE: 'manual' },
    { ...auto, FOLIOWEAVE_LOCAL_PAIRING_SECRET: 'synthetic-manual' },
  ]) {
    const manual = await connect(t, root, { ...selection, FOLIOWEAVE_AGENT_PROPOSALS: '1' }, true);
    const pending = await call(manual, 'propose_project', {
      requestKey: randomUUID(), name: 'Protected', publicationTitle: 'Synthetic',
    });
    assert.equal(pending.state, 'pending');
    assert.equal(pending.requiresPairedEditor, true);
    assert.equal((await loadProposal(root, pending.requestId)).manualOnly, true);
  }
});

async function verifyModeGuide(
  t: test.TestContext, root: string, env: Record<string, string>, writable: boolean, automatic: boolean,
) {
  const client = await connect(t, root, env, true);
  const registered = await listAllTools(client);
  const names = new Set(registered.map(tool => tool.name));
  const guide = await call(client, 'get_production_guide');
  const prompt = await client.getPrompt({ name: 'prepare_magazine_issue' });
  assert.equal(prompt.messages[0].content.type, "text");
  assert.equal(prompt.messages[0].content.text, guide.workflow.join('\n'));
  assert.equal(guide.proposals, writable);
  assert.equal(guide.localMode, automatic ? 'auto' : 'manual');
  if (automatic) assert.doesNotMatch(guide.workflow.join('\n'), /pairing|paired editor|await-editor/);
  const stages = Object.values(guide.stages as Record<string, string[]>).flat();
  for (const name of stages) assert.ok(names.has(name), 'Unavailable recommendation ' + name);
  assert.equal(stages.includes('preview_inbox'), false);
  assert.equal(stages.includes('package_native_draft'), automatic);
  assert.equal(stages.includes('list_issue_runs'), writable);
  assert.ok(stages.includes('inspect_native_stages'));
  for (const [tool, readOnly] of [
    ['evaluate_joint_issue_plan', true], ['inspect_publication_profile', true],
    ['export_publication_profile', false], ['import_publication_profile', false],
  ] as const) {
    assert.equal(stages.includes(tool), readOnly || writable, tool);
    const item = registered.find(row => row.name === tool);
    assert.equal(Boolean(item), readOnly || writable);
    if (!item) continue;
    assert.equal(item.annotations?.readOnlyHint, readOnly);
    assert.equal(item.inputSchema.additionalProperties, false);
    const reply = await client.callTool({ name: tool, arguments: { path: 'outside', expectedVersion: 0 } });
    assert.equal(reply.isError, true, tool);
  }
}

test('guide, prompt and registration agree on plans and profiles in each mode', async t => {
  const root = await workspace(t);
  const modes: [Record<string, string>, boolean, boolean][] = [
    [{ ...auto, FOLIOWEAVE_AGENT_PROPOSALS: '0' }, false, false],
    [{ FOLIOWEAVE_LOCAL_MODE: 'manual', FOLIOWEAVE_AGENT_PROPOSALS: '1' }, true, false],
    [auto, true, true],
  ];
  for (const [env, writable, automatic] of modes) {
    await verifyModeGuide(t, root, env, writable, automatic);
  }
});

test('controlled CLI reports a recorded native failure on both command paths without dispatching', async t => {
  const root = await workspace(t);
  await startHostForEnv(t, root, auto);
  const intercept = `
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    Client.prototype.callTool = async ({ name }) => {
      if (name !== 'run_controlled_issue') throw Error('UNEXPECTED_CALL');
      const view = { nativeRecord: { status: 'rolled-back' }, next: 'inspect_native_stages' };
      return { content: [{ type: 'text', text: JSON.stringify({ view, publicationApproved: false }) }] };
    };
    await import('./tools/folioweave.ts');
  `;
  for (const args of [['issue', 'controlled'], ['call', 'run_controlled_issue']]) {
    const reply = await runAsync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e', intercept, 'tools/folioweave.ts', ...args, '-',
    ], {
      input: '{}',
      env: { PATH: process.env.PATH, FOLIOWEAVE_DATA_DIR: root, ...auto },
    });
    assert.equal(reply.status, 1, reply.stderr + reply.stdout);
    const result = JSON.parse(reply.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.data.view.nativeRecord.status, 'rolled-back');
    assert.equal(result.data.publicationApproved, false);
  }
});
