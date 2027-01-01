import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { announceDraftWriter } from '../src/server/agent-proposal-store.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import { bounded, nativeStageReply } from '../src/server/mcp/production-responses.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { savedRecipe } from '../src/server/production/run.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository, getProjectWriterLockIdentity } from '../src/server/writer-authority.ts';
import { controlledIssue, produceIssue } from '../tools/controlled-issue.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const selection = { projectId: 'project-1', runRef: '1'.repeat(64) };
const nativeStages = ['native_compose', 'native_reflow', 'native_image_qc', 'native_toc_convergence', 'native_proof_render'];
const digest = (index: number) => String(index + 2).repeat(64);
const ready = (index: number) => ({
  ...selection, stage: nativeStages[index], expectedDigest: digest(index),
  readyToPropose: false, readyForNativeStage: true, automaticLocal: true,
  requiresPairedEditor: false, publicationApproved: false,
});

function scriptedClient(reply: (name: string, args: Record<string, unknown>) => unknown) {
  return {
    async callTool({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) {
      return { content: [{ type: 'text', text: JSON.stringify(reply(name, args)) }] };
    },
  } as unknown as Client;
}

test('issue produce follows the native readiness flag independently of proposal readiness and pins each digest', async () => {
  let index = 0;
  const client = scriptedClient((name, args) => {
    if (name === 'start_issue_run') {
      assert.equal(args.nativeWordStructures, true);
      assert.equal(args.allowLaunch, undefined);
      return selection;
    }
    if (name === 'resume_issue_run') {
      assert.deepEqual(args, selection);
      return ready(index);
    }
    assert.equal(name, 'advance_native_stage');
    const stage = nativeStages[index];
    assert.deepEqual(args, { ...selection, stage, expectedDigest: digest(index), allowLaunch: true });
    index++;
    return {
      ...selection, stage, record: { stage, status: 'completed' },
      nextStage: nativeStages[index] ?? null, publicationApproved: false,
    };
  });
  const result = await produceIssue(client, 'start_issue_run', {
    recipe: { source: { projectId: selection.projectId }, nativeWordStructures: true },
    allowedStages: nativeStages, allowLaunch: true,
  });
  assert.equal(index, 5);
  assert.equal(result.proposed, 5);
  assert.ok('nativeRecord' in result && result.stage === 'native_proof_render' && result.nextStage === null);
  assert.equal(result.publicationApproved, false);
  assert.deepEqual(result.resume, selection);
});

test('manual, disallowed and stale native steps never invoke the execution tool', async () => {
  for (const [view, options] of [
    [{ ...ready(0), automaticLocal: false, requiresPairedEditor: true }, {}],
    [ready(0), { allowedStages: ['native_proof_render'] }],
    [ready(0), { expectedFirstDigest: 'a'.repeat(64) }],
  ] as const) {
    const calls: string[] = [];
    const result = await controlledIssue(scriptedClient((name) => { calls.push(name); return view; }), {
      ...selection, ...options,
    });
    assert.deepEqual(calls, ['resume_issue_run']);
    assert.equal(result.proposed, 0);
    assert.deepEqual(result.resume, selection);
  }
});

test('wrong native reply identity and reconciliation stops preserve the selection and never auto-retry', async () => {
  for (const patch of [
    { projectId: 'other-project' }, { runRef: 'a'.repeat(64) }, { stage: 'native_reflow' },
    { record: { stage: 'native_compose', status: 'reconciliation-required' } },
  ]) {
    const calls: string[] = [];
    const client = scriptedClient((name, args) => {
      calls.push(name);
      if (name === 'resume_issue_run') return ready(0);
      assert.ok(!args.allowLaunch);
      return {
        ...selection, stage: 'native_compose', record: { stage: 'native_compose', status: 'completed' },
        publicationApproved: false, nextStage: 'native_reflow', ...patch,
      };
    });
    const result = await controlledIssue(client, selection);
    assert.deepEqual(calls, ['resume_issue_run', 'advance_native_stage']);
    assert.ok('next' in result && result.next === 'inspect_native_stages');
    assert.deepEqual(result.resume, selection);
    assert.equal(result.proposed, 'record' in patch ? 1 : 0);
  }
});

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  const [{ text }] = result.content as Array<{ text: string }>;
  assert.ok(!result.isError, name + ' ' + text);
  return JSON.parse(text) as T;
}

test('imported recipe preserves reviewed native options and an auto MCP session advances applied proposals without waiting', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-controlled-workspace-')));
  const inbox = await realpath(await mkdtemp(join(tmpdir(), 'fw-controlled-inbox-')));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(inbox, { recursive: true, force: true });
  });
  const writer = await createLeasedTestProjectRepository(root);
  await writer.ensureInitialized();
  const { projectId } = writer.createProject({ name: 'Test', publicationTitle: 'Synthetic' });
  await releaseLeasedTestProjectRepository(writer);
  // The template has one visible 45-character Story. Use a comparably sized,
  // unstyled synthetic article so ordered allocation can make one safe match.
  const word = await JSZip.loadAsync(await buildSyntheticDocxBuffer('plain-article'));
  word.file('word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Tek yazılı deneme için sentetik bir paragraf.</w:t></w:r></w:p></w:body></w:document>');
  await writeFile(join(inbox, 'article.docx'), await word.generateAsync({ type: 'nodebuffer' }));
  await writeFile(join(inbox, 'template.idml'), await buildSyntheticIdmlBuffer('turkish-multipage-base'));
  const lease = await acquireProjectWriterLease(root, { createRoot: false });
  const hostRepo = new ProjectRepository(join(root, 'projects-v1'));
  bindProjectRepository(lease, hostRepo);
  await hostRepo.ensureInitialized();
  const previousInboxEnv = process.env.FOLIOWEAVE_INBOX_DIR;
  process.env.FOLIOWEAVE_INBOX_DIR = inbox;
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: hostRepo,
    agentProposalsEnabled: true,
    localMode: 'auto',
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const lockIdentity = getProjectWriterLockIdentity(lease);
  const removeAnnouncement = app.locals.startLocalQueue
    ? await announceDraftWriter(root, {
        lockPath: lockIdentity.lockPath,
        lockDev: lockIdentity.lockDev,
        lockIno: lockIdentity.lockIno,
        port,
      })
    : undefined;
  app.locals.startLocalQueue?.();
  const hostIpc = await startHostReadIpc({
    dataRoot: root,
    repository: hostRepo,
    port,
    agentProposalsEnabled: app.locals.agentProposalsEnabled === true,
    proposalSessionToken: app.locals.proposalSessionToken as string | undefined,
    inboxConfigured: true,
  });
  t.after(async () => {
    if (previousInboxEnv === undefined) delete process.env.FOLIOWEAVE_INBOX_DIR;
    else process.env.FOLIOWEAVE_INBOX_DIR = previousInboxEnv;
    app.locals.stopLocalQueue?.();
    await removeAnnouncement?.().catch(() => {});
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await lease.release();
  });

  const [clientTransport, hostTransport] = InMemoryTransport.createLinkedPair();
  const env = { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_INBOX_DIR: inbox, FOLIOWEAVE_LOCAL_MODE: 'auto' };
  const session = await startStdioMcpServer({ env, transport: hostTransport });
  const client = new Client({ name: 'synthetic-issue', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await session.server.close(); });

  const preview = await call<{ snapshot: string; items: Array<{ reference: string }> }>(client, 'preview_inbox', {});
  assert.equal(preview.items.length, 2);
  const receipt = await call<{ state: string; requestId: string }>(client, 'propose_inbox_import', {
    requestKey: randomUUID(), projectId, snapshot: preview.snapshot, references: preview.items.map(row => row.reference),
  });
  assert.equal(receipt.state, 'applied');
  const source = {
    projectId, importRequests: [receipt.requestId], defaultSection: 'Articles',
    issueTitle: 'Synthetic test', issueNumber: '22', targetPageBudget: 16,
  };
  const reviewed = await call<{
    expectedDigest: string;
    items: Array<{ kind: string; fileId: string; sourceSha256: string }>;
  }>(client, 'preview_imported_issue', source);
  const idml = reviewed.items.find(row => row.kind === 'idml')!;
  const recipe = {
    ...source, requestKey: randomUUID(), expectedDigest: reviewed.expectedDigest,
    layout: { layoutFileId: idml.fileId, layoutSha256: idml.sourceSha256 },
    nativeWordStructures: true, allowDraftFontWarnings: true,
  };
  const started = await call<{ runRef: string }>(client, 'start_imported_issue', recipe);
  const cursor = { projectId, runRef: started.runRef };
  const stored = await savedRecipe(root, cursor);
  assert.equal(stored.nativeWordStructures, true);
  assert.equal(stored.allowDraftFontWarnings, true);
  assert.equal(stored.intake?.digest, reviewed.expectedDigest);
  const options = await call<typeof recipe>(client, 'inspect_issue_run', cursor);
  assert.equal(options.nativeWordStructures, true);
  assert.equal(options.allowDraftFontWarnings, true);
  const first = await call<{ automaticLocal: boolean; expectedDigest: string }>(client, 'resume_issue_run', cursor);
  assert.equal(first.automaticLocal, true);
  const applied = await call<{
    view: { reason?: string; stage?: string; receipt?: unknown }; submitted: string[];
    resumeSelection: typeof cursor; automaticLocal: boolean; publicationApproved: boolean;
  }>(client, 'run_controlled_issue', {
    ...cursor, allowedStages: ['create_issue', 'bind_stories'], expectedFirstDigest: first.expectedDigest,
    maxProposals: 2, waitSeconds: 0, allowLaunch: false,
  });
  assert.equal(applied.automaticLocal, true);
  assert.deepEqual(applied.resumeSelection, cursor);
  assert.equal(applied.publicationApproved, false);
  assert.deepEqual(applied.submitted, ['create_issue', 'bind_stories'], JSON.stringify(applied));
  const next = await call<ReturnType<typeof ready>>(client, 'resume_issue_run', cursor);
  assert.equal(next.stage, 'native_compose', JSON.stringify(next));
  assert.equal(next.readyForNativeStage, true);
  assert.equal(next.automaticLocal, true);
  // Replay the identical import intent in another process. Its allowlist
  // excludes every native stage, even if this machine has an active host.
  const retried = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', 'issue', 'produce-import', '-'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env, FOLIOWEAVE_LOCAL_PAIRING_SECRET: '', FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.write(JSON.stringify({ recipe, allowedStages: ['create_issue', 'bind_stories'], allowLaunch: false }));
    child.stdin.end();
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 20_000);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  assert.equal(retried.status, 0, retried.stdout + retried.stderr);
  const blocked = JSON.parse(retried.stdout).data;
  assert.equal(blocked.stop, 'stage-not-permitted');
  assert.deepEqual(blocked.resume, cursor);
  assert.equal(blocked.view.expectedDigest, next.expectedDigest);
  assert.equal(blocked.proposed, 0);
  const duplicate = await client.callTool({
    name: 'start_imported_issue', arguments: { ...recipe, requestKey: randomUUID() },
  });
  assert.equal(duplicate.isError, true);
  assert.match(JSON.stringify(duplicate.content), /USE_EXISTING_PLAN/);

  const stale = await call<{ submitted: string[]; view: { reason: string } }>(client, 'run_controlled_issue', {
    ...cursor, allowedStages: ['native_compose'], expectedFirstDigest: '0'.repeat(64),
  });
  assert.deepEqual(stale.submitted, []);
  assert.equal(stale.view.reason, 'step-changed');

  // A bound-template run must reject a document override before host discovery.
  const rejected = await call<{ proposed: number; view: { reason: string; next: string } }>(client, 'run_controlled_issue', {
    ...cursor, allowedStages: ['native_compose'], expectedFirstDigest: next.expectedDigest, nativeDocumentPath: null,
  });
  assert.equal(rejected.proposed, 0);
  assert.equal(rejected.view.reason, 'NATIVE_WORD_LAYOUT_AUTOMATIC_DERIVATIVE_REQUIRED');
  assert.equal(rejected.view.next, 'inspect_native_stages');
});

test('large native reports retain a bounded receipt without mutating the stored stage evidence', () => {
  const record = {
    stage: 'native_reflow' as const, status: 'rolled-back' as const, digest: digest(0),
    updatedAt: new Date().toISOString(), rolledBack: true,
    oversetStoryIds: Array.from({ length: 500 }, (_, i) => digest(1) + i),
  };
  assert.equal(bounded({ record }).isError, true);
  const compact = nativeStageReply(record);
  assert.ok('detailsOmitted' in compact && compact.detailsOmitted);
  assert.equal(compact.oversetStoryCount, 500);
  assert.equal(compact.rolledBack, true);
  assert.equal(compact.digest, record.digest);
  assert.equal(bounded({ ...selection, record: compact }).isError, false);
  assert.equal(record.oversetStoryIds.length, 500);
});
