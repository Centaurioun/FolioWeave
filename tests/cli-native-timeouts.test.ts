import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import { callCliTool, controlledIssue } from '../tools/controlled-issue.ts';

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

function runInterruptedCli(
  command: readonly string[],
  root: string,
  input: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e', interrupted, 'tools/folioweave.ts', ...command, '-',
    ], {
      env: { PATH: process.env.PATH, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'auto' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Interrupted CLI timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
}

test('native CLI calls budget the allowed stages and inspect uncertain outcomes without replaying writes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-timeout-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lease = await acquireProjectWriterLease(root);
  const hostRepo = new ProjectRepository(join(root, 'projects-v1'));
  bindProjectRepository(lease, hostRepo);
  await hostRepo.ensureInitialized();
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: hostRepo,
    agentProposalsEnabled: true,
    localMode: 'auto',
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: root,
    repository: hostRepo,
    port,
    agentProposalsEnabled: true,
    proposalSessionToken: app.locals.proposalSessionToken as string | undefined,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await lease.release();
  });
  for (const [command, name, controls, timeout] of [
    [['issue', 'native-advance'], 'advance_native_stage', { expectedDigest: digest, stage: stages[4] }, 300_000],
    [['issue', 'controlled'], 'run_controlled_issue', { allowedStages: stages, maxProposals: 5 }, 1_560_000],
    [['call', 'run_controlled_issue'], 'run_controlled_issue', { allowedStages: stages, maxProposals: 2 }, 660_000],
  ] as const) {
    const result = await runInterruptedCli(
      command,
      root,
      JSON.stringify({ ...selection, ...controls, nativeDocumentPath: '/sensitive/input.indd' }),
    );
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
