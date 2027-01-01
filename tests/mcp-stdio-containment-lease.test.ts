import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppServer } from '../server.ts';
import { createFolioWeaveMcpServer, MCP_OUTPUT_LIMITS } from '../src/server/mcp/server.ts';
import {
  HostProposalLeaseManager,
  PROPOSAL_LEASE_DIR,
  verifyProposalSessionLease,
} from '../src/server/mcp/proposal-lease.ts';
import { createReadBoundaryStdio } from '../src/server/mcp/read-boundary-stdio.ts';
import { createReadBoundaryTransport } from '../src/server/mcp/read-boundary.ts';
import {
  McpPreflightError,
  preflightMcpDataDir,
  startStdioMcpServer,
  STDIO_BOUNDARY_LIMITS,
} from '../src/server/mcp/stdio.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { ProjectRepository } from '../src/server/repository.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

const ALL_19_WRITE_TOOL_CALLS: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }> = [
  // agent-proposals.ts (4)
  {
    name: 'propose_profile_template',
    args: {
      requestKey: randomUUID(),
      expectedDigest: SHA_A,
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      eraId: 'era-2026',
      designVersion: 1,
      layoutSha256: SHA_B,
    },
  },
  {
    name: 'propose_reference_era',
    args: {
      requestKey: randomUUID(),
      projectId: 'proj-1',
      label: 'Modern Era',
      expectedStateVersion: 0,
      references: [
        { fileId: 'file-1', sourceSha256: SHA_A },
        { fileId: 'file-2', sourceSha256: SHA_B },
      ],
    },
  },
  {
    name: 'propose_project',
    args: { requestKey: randomUUID(), name: 'Leased Pilot', publicationTitle: 'Leased Journal' },
  },
  {
    name: 'propose_issue',
    args: {
      requestKey: randomUUID(),
      projectId: 'proj-1',
      issueTitle: 'Issue 1',
      issueNumber: '1',
      targetPageBudget: 16,
      manuscripts: [{ fileId: 'file-1', sourceSha256: SHA_A, section: 'News' }],
    },
  },
  // production-runs.ts (5)
  {
    name: 'start_imported_issue',
    args: {
      requestKey: randomUUID(),
      expectedDigest: SHA_A,
      projectId: 'proj-1',
      issueTitle: 'Imported Issue',
      issueNumber: '2',
      targetPageBudget: 16,
      importRequests: [SHA_B],
      defaultSection: 'News',
      layout: { layoutFileId: 'file-1', layoutSha256: SHA_C },
    },
  },
  {
    name: 'start_issue_run',
    args: {
      requestKey: randomUUID(),
      layout: { layoutFileId: 'file-1', layoutSha256: SHA_A },
      source: {
        kind: 'new',
        projectId: 'proj-1',
        issueTitle: 'Run Issue',
        issueNumber: '3',
        targetPageBudget: 16,
        manuscripts: [{ fileId: 'file-2', sourceSha256: SHA_B, section: 'News' }],
      },
    },
  },
  {
    name: 'adjust_issue_run',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      runRef: SHA_A,
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
      changes: {},
    },
  },
  {
    name: 'run_controlled_issue',
    args: {
      projectId: 'proj-1',
      runRef: SHA_A,
      allowedStages: ['create_issue'],
      waitSeconds: 0,
      maxProposals: 1,
    },
  },
  {
    name: 'advance_issue_run',
    args: { projectId: 'proj-1', runRef: SHA_A, expectedDigest: SHA_B },
  },
  // production-drafts.ts (4)
  {
    name: 'propose_revision_reuse',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
    },
  },
  {
    name: 'propose_ordered_bindings',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
    },
  },
  {
    name: 'propose_styled_issue',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
    },
  },
  {
    name: 'propose_issue_images',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
      sources: [{ position: 1, fileId: 'file-img', sourceSha256: SHA_A }],
    },
  },
  // composition.ts (4)
  {
    name: 'propose_continuation_draft',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      expectedDigest: SHA_B,
      requestKey: randomUUID(),
    },
  },
  {
    name: 'propose_issue_revision',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      replacements: [{ position: 1, originalSha256: SHA_C, fileId: 'file-2', sourceSha256: SHA_A }],
      requestKey: randomUUID(),
      expectedDigest: SHA_B,
    },
  },
  {
    name: 'propose_story_bindings',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      assignments: [{ fileId: 'file-2', sourceSha256: SHA_B, storyRef: SHA_C }],
      requestKey: randomUUID(),
    },
  },
  {
    name: 'propose_idml_composition',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      styles: [{ sourceRef: SHA_A, paragraphRef: SHA_B }],
      requestKey: randomUUID(),
    },
  },
  // image-planning.ts (1)
  {
    name: 'propose_image_plan',
    args: {
      projectId: 'proj-1',
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'file-1',
      layoutSha256: SHA_A,
      assignments: [{ position: 1, fileId: 'file-img', sourceSha256: SHA_B, frameRef: SHA_C, fit: 'contain' }],
      remove: [],
      expectedDigest: SHA_A,
      requestKey: randomUUID(),
    },
  },
  // inbox.ts (1)
  {
    name: 'propose_inbox_import',
    args: {
      projectId: 'proj-1',
      requestKey: randomUUID(),
      snapshot: SHA_A,
      references: [SHA_B],
    },
  },
  // neon106/native-stage-tools.ts (3)
  {
    name: 'package_native_draft',
    args: {
      projectId: 'proj-1',
      runRef: SHA_A,
      expectedPdfSha256: SHA_B,
      expectedInddSha256: SHA_C,
    },
  },
  {
    name: 'reconcile_failed_native_draft',
    args: {
      projectId: 'proj-1',
      runRef: SHA_A,
      executionRunId: randomUUID(),
      expectedDigest: SHA_B,
    },
  },
  {
    name: 'advance_native_stage',
    args: {
      projectId: 'proj-1',
      runRef: SHA_A,
      expectedDigest: SHA_B,
    },
  },
  // publication-design.ts (2)
  {
    name: 'export_publication_profile',
    args: {
      projectId: 'proj-1',
      eraId: 'era-2026',
      expectedVersion: 1,
      expectedDigest: SHA_A,
    },
  },
  {
    name: 'import_publication_profile',
    args: {
      projectId: 'proj-1',
      eraId: 'era-2026',
      expectedVersion: 1,
      bundleSha256: SHA_A,
    },
  },
];

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('preflightMcpDataDir rejects group-readable and world-readable modes (0o077) on data root and child directories', (t) => {
  for (const mode of [0o750, 0o755, 0o770, 0o777]) {
    const dir = makeTempDir(t, 'fw-priv-root-');
    chmodSync(dir, mode);
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
      `expected 0o${mode.toString(8)} data root to fail with DATA_DIR_NOT_PRIVATE`,
    );
  }

  for (const child of ['projects-v1', 'agent-proposals-v1', 'production-recipes-v1', 'publication-profiles-v1', PROPOSAL_LEASE_DIR]) {
    const dir = makeTempDir(t, `fw-priv-${child}-`);
    const childPath = path.join(dir, child);
    mkdirSync(childPath, { mode: 0o700 });
    assert.equal(preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }).canonicalDataDir, dir);

    chmodSync(childPath, 0o750);
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
      `expected 0o750 ${child} to fail with DATA_DIR_NOT_PRIVATE`,
    );
    chmodSync(childPath, 0o700);
  }
});

test('list_projects and get_project_overview enforce response byte caps and return fixed codes on Zod parse failure', async (t) => {
  const root = makeTempDir(t, 'fw-core-caps-');
  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
  });

  const server = createFolioWeaveMcpServer(repo);
  const client = new Client({ name: 'caps-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const originalList = repo.listProjects.bind(repo);
  const originalOverview = repo.getProjectOverview.bind(repo);

  // Zod parse failure returns fixed INVALID_PROJECTION without throwing or leaking Zod internals
  repo.listProjects = (() => [
    { projectId: 'proj-bad', name: 'x'.repeat(300), publicationTitle: 'Pub', createdAt: new Date().toISOString(), isSampleData: false },
  ]) as typeof repo.listProjects;
  const badList = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(badList.isError, true);
  assert.equal((badList.content as Array<{ text: string }>)[0]?.text, 'INVALID_PROJECTION');

  // Byte cap exceeded returns fixed RESULT_TOO_LARGE
  repo.listProjects = (() =>
    Array.from({ length: MCP_OUTPUT_LIMITS.projects }, (_, i) => ({
      projectId: `proj-${i}`,
      name: 'N'.repeat(200),
      publicationTitle: 'T'.repeat(400),
      createdAt: new Date().toISOString(),
      isSampleData: false,
    }))
  ) as typeof repo.listProjects;
  const oversizedList = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(oversizedList.isError, true);
  assert.equal((oversizedList.content as Array<{ text: string }>)[0]?.text, 'RESULT_TOO_LARGE');

  repo.listProjects = originalList;
  const project = repo.createProject({ name: 'Cap Project', publicationTitle: 'Cap Journal' });
  const base = repo.getProjectOverview(project.projectId)!;

  // Overview invalid projection returns fixed INVALID_PROJECTION
  repo.getProjectOverview = (() => ({
    ...base,
    files: [{ fileId: 'file-1', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: 'not-hex', status: 'parsed', proofKind: 'none', isSampleData: false }],
  })) as unknown as typeof repo.getProjectOverview;
  const badOverview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(badOverview.isError, true);
  assert.equal((badOverview.content as Array<{ text: string }>)[0]?.text, 'INVALID_PROJECTION');

  // Overview byte cap exceeded returns fixed RESULT_TOO_LARGE
  const longPlan = { ...base.issuePlans[0]!, issueTitle: 'I'.repeat(500) };
  const fakeFile = { fileId: 'file-12345678', projectId: project.projectId, kind: 'idml', sizeBytes: 1, sha256: SHA_A, status: 'parsed', proofKind: 'none', isSampleData: false };
  repo.getProjectOverview = (() => ({
    ...base,
    files: Array(MCP_OUTPUT_LIMITS.filesPerProject).fill(fakeFile),
    issuePlans: Array(MCP_OUTPUT_LIMITS.plansPerProject).fill(longPlan),
  })) as unknown as typeof repo.getProjectOverview;
  const oversizedOverview = await client.callTool({ name: 'get_project_overview', arguments: { projectId: project.projectId } });
  assert.equal(oversizedOverview.isError, true);
  assert.equal((oversizedOverview.content as Array<{ text: string }>)[0]?.text, 'RESULT_TOO_LARGE');
  repo.getProjectOverview = originalOverview;
});

test('stdio-service boundary transport closes on oversized or malformed frames without reaching tool handlers', async () => {
  for (const frame of [
    Buffer.alloc(STDIO_BOUNDARY_LIMITS.frameBytes + 16, 65),
    Buffer.from('{not-json}\n'),
    Buffer.from([0xff, 0xfe, 10]),
  ]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const stdio = createReadBoundaryStdio(input, output, {
      frameBytes: STDIO_BOUNDARY_LIMITS.frameBytes,
      maxItems: STDIO_BOUNDARY_LIMITS.maxItems,
      maxDepth: STDIO_BOUNDARY_LIMITS.maxDepth,
    });
    const boundary = createReadBoundaryTransport(stdio, {
      mode: 'stdio-service',
      allowedTools: new Set(['list_projects']),
      serverName: 'folioweave-services',
      serverVersion: '1.0.0',
      ...STDIO_BOUNDARY_LIMITS,
    });
    let dispatched = 0;
    let closed = 0;
    let errors = 0;
    boundary.onmessage = () => { dispatched++; };
    boundary.onerror = () => { errors++; };
    boundary.onclose = () => { closed++; };
    await boundary.start();
    input.write(frame);
    assert.equal(dispatched, 0);
    assert.equal(errors, 1);
    assert.equal(closed, 1);
    input.destroy();
    output.destroy();
  }
});

test('all 24 write-annotated tools fail closed when host session lease is absent, expired, forged, or revoked', async (t) => {
  const root = makeTempDir(t, 'fw-lease-19-');
  const inboxDir = makeTempDir(t, 'fw-inbox-19-');
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  await releaseLeasedTestProjectRepository(repo);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: {
      FOLIOWEAVE_DATA_DIR: root,
      FOLIOWEAVE_AGENT_PROPOSALS: '1',
      FOLIOWEAVE_INBOX_DIR: inboxDir,
    },
    transport: serverTransport,
  });
  const client = new Client({ name: 'lease-19-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  // Confirm all 24 write-annotated tools match our matrix exactly
  const catalog = (await client.listTools()).tools;
  const writeToolNames = catalog
    .filter((tool) => tool.annotations?.readOnlyHint === false)
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(
    writeToolNames,
    ALL_19_WRITE_TOOL_CALLS.map((entry) => entry.name).sort(),
    'Expected exact 24 write-annotated tools',
  );
  assert.equal(writeToolNames.length, 24);

  const assertNoDiskWrites = () => {
    const proposalDir = path.join(root, 'agent-proposals-v1');
    const recipeDir = path.join(root, 'production-recipes-v1');
    const profileDir = path.join(root, 'publication-profiles-v1');
    if (existsSync(proposalDir)) assert.deepEqual(readdirSync(proposalDir), []);
    if (existsSync(recipeDir)) assert.deepEqual(readdirSync(recipeDir), []);
    if (existsSync(profileDir)) assert.deepEqual(readdirSync(profileDir), []);
  };

  // 1. Absent lease -> PROPOSAL_LEASE_REQUIRED across all 19 tools
  for (const { name, args } of ALL_19_WRITE_TOOL_CALLS) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} must fail closed without lease`);
    assert.equal(JSON.parse((res.content as Array<{ text: string }>)[0]!.text), 'PROPOSAL_LEASE_REQUIRED', `${name} expected PROPOSAL_LEASE_REQUIRED`);
  }
  assertNoDiskWrites();

  // 2. Expired lease -> PROPOSAL_LEASE_EXPIRED across all 19 tools
  const expiredManager = new HostProposalLeaseManager(root, {
    ttlMs: 1_000,
    now: () => Date.now() - 60_000,
  });
  await expiredManager.issue();
  t.after(() => expiredManager.revoke());
  for (const { name, args } of ALL_19_WRITE_TOOL_CALLS) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} must fail closed on expired lease`);
    assert.equal(JSON.parse((res.content as Array<{ text: string }>)[0]!.text), 'PROPOSAL_LEASE_EXPIRED', `${name} expected PROPOSAL_LEASE_EXPIRED`);
  }
  assertNoDiskWrites();

  // 3. Forged lease (tampered MAC) -> PROPOSAL_LEASE_INVALID across all 19 tools
  const leasePath = path.join(root, PROPOSAL_LEASE_DIR, 'lease.json');
  const forged = JSON.parse(readFileSync(leasePath, 'utf8')) as Record<string, unknown>;
  forged.expiresAt = Date.now() + 60_000;
  forged.mac = 'f'.repeat(64);
  writeFileSync(leasePath, JSON.stringify(forged), { mode: 0o600 });
  for (const { name, args } of ALL_19_WRITE_TOOL_CALLS) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} must fail closed on forged lease`);
    assert.equal(JSON.parse((res.content as Array<{ text: string }>)[0]!.text), 'PROPOSAL_LEASE_INVALID', `${name} expected PROPOSAL_LEASE_INVALID`);
  }
  assertNoDiskWrites();

  // 4. Revoked lease -> PROPOSAL_LEASE_REQUIRED
  expiredManager.revoke();
  const revokedRes = await client.callTool({
    name: 'propose_project',
    arguments: { requestKey: randomUUID(), name: 'Revoked', publicationTitle: 'Revoked Pub' },
  });
  assert.equal(revokedRes.isError, true);
  assert.equal(JSON.parse((revokedRes.content as Array<{ text: string }>)[0]!.text), 'PROPOSAL_LEASE_REQUIRED');
  assertNoDiskWrites();
});

test('server.ts issues a proposal lease only when agentProposalsEnabled is true and doctor/setup never leak secrets', async (t) => {
  const root = makeTempDir(t, 'fw-host-lease-');
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
  });

  const prevProposalsEnv = process.env.FOLIOWEAVE_AGENT_PROPOSALS;
  t.after(() => {
    if (prevProposalsEnv === undefined) delete process.env.FOLIOWEAVE_AGENT_PROPOSALS;
    else process.env.FOLIOWEAVE_AGENT_PROPOSALS = prevProposalsEnv;
  });

  // Manual mode with pairing disabled -> no lease issued even if env is 1
  process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';
  const unpairedApp = await createAppServer({
    dataRoot: root,
    projectRepository: repo,
    localMode: 'manual',
    pairingSecret: undefined,
  });
  assert.equal(unpairedApp.locals.proposalLeaseManager, undefined);
  assert.deepEqual(await verifyProposalSessionLease(root), { ok: false, code: 'PROPOSAL_LEASE_REQUIRED' });

  // Auto mode with FOLIOWEAVE_AGENT_PROPOSALS=0 -> no lease issued
  process.env.FOLIOWEAVE_AGENT_PROPOSALS = '0';
  const autoDisabledApp = await createAppServer({ dataRoot: root, projectRepository: repo });
  assert.equal(autoDisabledApp.locals.proposalLeaseManager, undefined);
  assert.deepEqual(await verifyProposalSessionLease(root), { ok: false, code: 'PROPOSAL_LEASE_REQUIRED' });
  process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';

  // Read-only mode -> no lease issued even with pairing secret
  const pairingSecret = 'local-test-pairing-secret-at-least-32-chars!!';
  const readOnlyRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const roApp = await createAppServer({ dataRoot: root, projectRepository: readOnlyRepo, readOnly: true, pairingSecret });
  assert.equal(roApp.locals.proposalLeaseManager, undefined);

  // Paired writable host with FOLIOWEAVE_AGENT_PROPOSALS=1 -> active lease issued
  const pairedApp = await createAppServer({ dataRoot: root, projectRepository: repo, pairingSecret });
  const manager = pairedApp.locals.proposalLeaseManager as HostProposalLeaseManager | undefined;
  assert.ok(manager, 'Expected HostProposalLeaseManager when agentProposalsEnabled is true');
  t.after(() => manager.revoke());

  const leaseKey = readFileSync(path.join(root, PROPOSAL_LEASE_DIR, 'lease.key'), 'utf8').trim();
  const leaseRecord = JSON.parse(readFileSync(path.join(root, PROPOSAL_LEASE_DIR, 'lease.json'), 'utf8')) as { mac: string };
  assert.equal((await verifyProposalSessionLease(root)).ok, true);

  // Connect stdio MCP server and verify production_doctor + propose_project work with active lease
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    transport: serverTransport,
  });
  const client = new Client({ name: 'host-leased-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  const doctorActive = await client.callTool({ name: 'production_doctor', arguments: {} });
  const doctorActiveText = (doctorActive.content as Array<{ text: string }>)[0]!.text;
  assert.equal(doctorActiveText.includes(leaseKey), false, 'doctor output must never leak lease signing key');
  assert.equal(doctorActiveText.includes(leaseRecord.mac), false, 'doctor output must never leak lease MAC');
  const doctorActiveJson = JSON.parse(doctorActiveText) as Record<string, unknown>;
  assert.equal(doctorActiveJson.proposalLeaseRequired, true);
  assert.equal(doctorActiveJson.proposalLease, 'active');

  const queued = await client.callTool({
    name: 'propose_project',
    arguments: { requestKey: randomUUID(), name: 'Approved Host Pilot', publicationTitle: 'Journal' },
  });
  assert.equal(queued.isError, false);
  const queuedText = (queued.content as Array<{ text: string }>)[0]!.text;
  assert.equal(queuedText.includes(leaseKey), false);
  assert.equal(queuedText.includes(leaseRecord.mac), false);
  assert.equal((JSON.parse(queuedText) as { state: string }).state, 'pending');

  // Revoking host lease immediately blocks subsequent writes and updates doctor diagnostics
  manager.revoke();
  const doctorRevoked = await client.callTool({ name: 'production_doctor', arguments: {} });
  const doctorRevokedJson = JSON.parse((doctorRevoked.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  assert.equal(doctorRevokedJson.proposalLease, 'PROPOSAL_LEASE_REQUIRED');
  assert.equal(doctorRevokedJson.next, 'start-paired-host-for-proposal-lease');

  const blocked = await client.callTool({
    name: 'propose_project',
    arguments: { requestKey: randomUUID(), name: 'After Revoke', publicationTitle: 'Journal' },
  });
  assert.equal(blocked.isError, true);
  assert.equal(JSON.parse((blocked.content as Array<{ text: string }>)[0]!.text), 'PROPOSAL_LEASE_REQUIRED');

  // Offline CLI doctor against 0o755 workspace reports DATA_DIR_NOT_PRIVATE
  const looseRoot = makeTempDir(t, 'fw-doctor-loose-');
  chmodSync(looseRoot, 0o755);
  const doctorCli = spawnSync(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', 'doctor'], {
    cwd: process.cwd(),
    env: { ...process.env, FOLIOWEAVE_DATA_DIR: looseRoot, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(doctorCli.status, 2);
  const cliPayload = JSON.parse(doctorCli.stdout.trim()) as Record<string, unknown>;
  assert.equal(cliPayload.code, 'DATA_DIR_NOT_PRIVATE');
  assert.equal(cliPayload.proposalLeaseRequired, true);
});
