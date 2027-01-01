import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { startHostMcpIpc } from '../src/server/mcp/host-ipc.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { callCliTool, controlledIssue } from '../tools/controlled-issue.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const selection = { projectId: 'synthetic', runRef: '1'.repeat(64) };
const digest = '2'.repeat(64);
const stages = ['native_compose', 'native_reflow', 'native_image_qc', 'native_toc_convergence', 'native_proof_render'];

test('the default MCP limit is one stage and duplicate or non-native steps cannot extend the timeout', async () => {
  const timeouts: Array<number | undefined> = [];
  const client = {
    async callTool(_request, _schema, options) {
      timeouts.push(options?.timeout);
      return { content: [] };
    },
  } satisfies Pick<Client, 'callTool'>;
  for (const controls of [
    { allowedStages: stages },
    { allowedStages: ['bind_stories', 'native_compose', 'native_compose'], maxProposals: 3 },
    { allowedStages: ['bind_stories'] },
  ]) {
    await callCliTool(client, 'run_controlled_issue', { ...selection, ...controls });
  }
  assert.deepEqual(timeouts, [360_000, 360_000, undefined]);
});

test('an interrupted automatic native step is never resubmitted', async () => {
  const calls: Array<[string, number | undefined]> = [];
  const client = {
    async callTool({ name }, _schema, options) {
      calls.push([name, options?.timeout]);
      if (name === 'resume_issue_run') {
        return { content: [{ type: 'text', text: JSON.stringify({
          ...selection, stage: 'native_compose', expectedDigest: digest,
          automaticLocal: true, readyForNativeStage: true, readyToPropose: false, publicationApproved: false,
        }) }] };
      }
      throw new Error('timed out');
    },
  } satisfies Pick<Client, 'callTool'>;
  const result = await controlledIssue(client as Client, selection);
  assert.deepEqual(calls, [['resume_issue_run', undefined], ['advance_native_stage', 300_000]]);
  assert.ok('error' in result && result.error === 'NATIVE_STAGE_OUTCOME_UNKNOWN');
  assert.equal(result.next, 'inspect_native_stages');
  assert.deepEqual(result.resume, selection);
});

// Exercise the CLI dispatch and error reporting, but intercept every tool call
// before it can reach the server or start any native work.
const interrupted = `
  import { Client } from '@modelcontextprotocol/sdk/client/index.js';
  Client.prototype.callTool = async function ({ name }, _schema, options) {
    process.stderr.write('CALL ' + JSON.stringify({ name, timeout: options?.timeout }) + '\\n');
    throw new Error('transport timed out with sensitive diagnostic text');
  };
  await import('./tools/folioweave.ts');
`;

test('native CLI calls budget the allowed stages and inspect uncertain outcomes without replaying writes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-timeout-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writer = await createLeasedTestProjectRepository(root);
  await writer.ensureInitialized();
  await releaseLeasedTestProjectRepository(writer);
  const openReadOnly = async () => {
    const repo = new ProjectRepository(join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
    await repo.ensureInitialized();
    return repo;
  };
  const hostIpc = await startHostMcpIpc({
    dataRoot: root,
    repository: await openReadOnly(),
    readRepository: openReadOnly,
    agentProposalsEnabled: true,
    env: { ...process.env, FOLIOWEAVE_LOCAL_MODE: 'auto' },
  });
  t.after(async () => { await hostIpc.close(); });
  for (const [command, name, controls, timeout] of [
    [['issue', 'native-advance'], 'advance_native_stage', { expectedDigest: digest, stage: stages[4] }, 300_000],
    [['issue', 'controlled'], 'run_controlled_issue', { allowedStages: stages, maxProposals: 5 }, 1_560_000],
    [['call', 'run_controlled_issue'], 'run_controlled_issue', { allowedStages: stages, maxProposals: 2 }, 660_000],
  ] as const) {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--import', 'tsx', '--input-type=module', '-e', interrupted, 'tools/folioweave.ts', ...command, '-',
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 20_000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      child.stdin.write(JSON.stringify({ ...selection, ...controls, nativeDocumentPath: '/sensitive/input.indd' }));
      child.stdin.end();
    });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const calls = result.stderr.split('\n').filter(line => line.startsWith('CALL '));
    assert.deepEqual(calls.map(line => JSON.parse(line.slice(5))), [{ name, timeout }]);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, false);
    assert.equal(output.code, 'NATIVE_STAGE_OUTCOME_UNKNOWN');
    assert.equal(output.next, 'inspect_native_stages');
    assert.equal(output.publicationApproved, false);
    assert.deepEqual(output.resume, selection);
    assert.doesNotMatch(result.stdout, /sensitive/);
  }
});
