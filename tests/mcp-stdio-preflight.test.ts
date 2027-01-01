const expectedReadOnlyTools = [
  'compare_design_eras',
  'compare_issue_schedules',
  'compare_layout_references',
  'compare_manuscript_versions',
  'compare_native_pages',
  'compare_publication_templates',
  'compare_returned_idml',
  'compare_returned_word_story',
  'evaluate_joint_issue_plan',
  'get_delivery_package',
  'get_issue_content_ledger',
  'get_issue_progress',
  'get_manuscript_findings',
  'get_native_bridge_status',
  'get_native_proof_summary',
  'get_native_run_status',
  'get_page_preview',
  'get_pending_decisions',
  'get_production_guide',
  'get_project_overview',
  'get_publication_design',
  'get_spread_preview',
  'inspect_design_recurrence',
  'inspect_image_plan',
  'inspect_issue_page_order',
  'inspect_layout_dependencies',
  'inspect_layout_targets',
  'inspect_manuscript',
  'inspect_manuscript_styles',
  'inspect_native_image_qc',
  'inspect_native_stages',
  'inspect_native_toc_and_folios',
  'inspect_production_readiness',
  'inspect_profile_matches',
  'inspect_publication_profile',
  'inspect_template_remainders',
  'inspect_three_way_revision',
  'inspect_word_objects',
  'list_image_replacement_options',
  'list_issue_outputs',
  'list_issue_plans',
  'list_layout_references',
  'list_manuscripts',
  'list_project_page',
  'list_projects',
  'list_proof_spreads',
  'next_issue_step',
  'plan_controlled_fit',
  'plan_issue_pages',
  'prepare_issue',
  'preview_idml_composition',
  'preview_image_plan',
  'preview_issue_budget',
  'preview_issue_images',
  'preview_issue_media',
  'preview_issue_revision',
  'preview_issue_styles',
  'preview_ordered_bindings',
  'preview_retouch_revision',
  'preview_revision_impact',
  'preview_revision_reuse',
  'preview_story_continuation',
  'preview_tail_pages',
  'preview_word_transfer',
  'production_doctor',
  'rank_image_frames',
  'rank_issue_templates',
  'recommend_issue_template',
  'reconcile_issue_text',
  'review_issue_manuscripts',
  'review_issue_mappings',
  'review_issue_sources',
  'review_measured_overflow',
  'review_native_proof',
  'review_section_pages',
  'suggest_article_layouts',
  'suggest_story_allocation',
];
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { acquireLocalDataLease, LocalDataLeaseConflictError } from '../src/server/local-backup.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  formatPreflightError,
  LEGACY_STDIO_OPT_IN_ENV_VAR,
  McpPreflightError,
  preflightMcpDataDir,
  startStdioMcpServer,
  type McpStdioErrorPayload,
} from '../src/server/mcp/stdio.ts';

const OPT_IN_ENV = { [LEGACY_STDIO_OPT_IN_ENV_VAR]: '1' } as const;

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'folioweave-mcp-preflight-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runStdioSubprocess(env: Record<string, string | undefined>) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'FOLIOWEAVE_DATA_DIR' || key === LEGACY_STDIO_OPT_IN_ENV_VAR || key === 'NODE_TEST_CONTEXT') continue;
    if (value !== undefined) childEnv[key] = value;
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: childEnv,
    input: '',
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function parseStderrError(stderr: string): McpStdioErrorPayload {
  const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 1, `Expected structured stderr line, got empty stderr`);
  return JSON.parse(lines[lines.length - 1]!) as McpStdioErrorPayload;
}

test('preflightMcpDataDir fails closed when explicit legacy STDIO opt-in env var is missing or not "1"', (t) => {
  const dataDir = makeTempDir(t);
  const invalidValues: Array<string | undefined> = [undefined, '', '0', 'false', 'true', 'yes', ' 1 ', '2'];
  for (const value of invalidValues) {
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dataDir, [LEGACY_STDIO_OPT_IN_ENV_VAR]: value } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'LEGACY_STDIO_DISABLED' && error.source === 'env',
      `Expected LEGACY_STDIO_DISABLED for ${JSON.stringify(value)}`,
    );
  }
  const subprocessResult = runStdioSubprocess({
    HOME: dataDir,
    FOLIOWEAVE_DATA_DIR: dataDir,
  });
  assert.equal(subprocessResult.status, 1);
  assert.equal(subprocessResult.stdout, '');
  const payload = parseStderrError(subprocessResult.stderr);
  assert.equal(payload.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(payload.code, 'LEGACY_STDIO_DISABLED');
  assert.equal(payload.envVar, LEGACY_STDIO_OPT_IN_ENV_VAR);
});

test('preflightMcpDataDir accepts a valid existing temp directory without mutating it', (t) => {
  const dataDir = makeTempDir(t);
  const result = preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataDir } });
  assert.equal(result.source, 'env');
  assert.equal(result.dataDir, dataDir);
  assert.equal(result.projectsRoot, path.join(result.canonicalDataDir, 'projects-v1'));
  assert.equal(existsSync(result.projectsRoot), false);
});

test('preflightMcpDataDir supports default HOME fallback when initialized and fails closed when missing', (t) => {
  const homeDir = makeTempDir(t, 'folioweave-mcp-home-');
  const expectedDefault = path.join(homeDir, '.local', 'share', 'folioweave');

  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, HOME: homeDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND' && error.source === 'default',
  );
  assert.equal(existsSync(path.join(homeDir, '.local')), false);

  mkdirSync(expectedDefault, { recursive: true, mode: 0o700 });
  const result = preflightMcpDataDir({ env: { ...OPT_IN_ENV, HOME: homeDir } });
  assert.equal(result.source, 'default');
  assert.equal(result.dataDir, expectedDefault);
  assert.equal(result.projectsRoot, path.join(result.canonicalDataDir, 'projects-v1'));
});

test('preflightMcpDataDir rejects empty, whitespace, control-character, backslash, and traversal paths', (t) => {
  const base = makeTempDir(t);
  const malformedInputs = [
    '',
    '   ',
    ` ${base}`,
    `${base} `,
    `${base}\0evil`,
    `${base}\nevil`,
    '/',
    '\\tmp\\data',
    `${base}/../other`,
    `${base}/./nested`,
    `${base}//nested`,
  ];

  for (const input of malformedInputs) {
    assert.throws(
      () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: input } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_MALFORMED',
      `Expected DATA_DIR_MALFORMED for ${JSON.stringify(input)}`,
    );
  }
});

test('preflightMcpDataDir rejects non-absolute and relative paths', () => {
  const relativeInputs = ['relative/path', './data', '../data', '.', '~', '~/folioweave'];
  for (const input of relativeInputs) {
    assert.throws(
      () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: input } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_ABSOLUTE',
      `Expected DATA_DIR_NOT_ABSOLUTE for ${JSON.stringify(input)}`,
    );
  }
});

test('preflightMcpDataDir rejects missing targets and non-existent parents without creating directories', (t) => {
  const base = makeTempDir(t);
  const missingTarget = path.join(base, 'missing-target');
  const missingParent = path.join(base, 'missing-parent', 'data');

  for (const target of [missingTarget, missingParent]) {
    assert.throws(
      () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: target } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND',
    );
  }
  assert.equal(existsSync(missingTarget), false);
  assert.equal(existsSync(path.join(base, 'missing-parent')), false);
});

test('preflightMcpDataDir rejects a regular file as data dir or parent component', (t) => {
  const base = makeTempDir(t);
  const filePath = path.join(base, 'not-a-dir');
  writeFileSync(filePath, 'plain-file', 'utf8');

  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: filePath } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_DIRECTORY',
  );
  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: path.join(filePath, 'nested') } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_DIRECTORY',
  );
});

test('preflightMcpDataDir rejects symlink data dir, symlink parent escape, and symlinked internal store entries', (t) => {
  const base = makeTempDir(t);
  const outsideTarget = makeTempDir(t, 'folioweave-mcp-outside-');
  const nestedReal = path.join(outsideTarget, 'nested');
  mkdirSync(nestedReal, { mode: 0o700 });

  const symlinkLeaf = path.join(base, 'symlink-leaf');
  symlinkSync(outsideTarget, symlinkLeaf);
  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: symlinkLeaf } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: path.join(symlinkLeaf, 'nested') } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  const dataWithSymlinkStore = path.join(base, 'with-symlink-store');
  mkdirSync(dataWithSymlinkStore, { mode: 0o700 });
  symlinkSync(outsideTarget, path.join(dataWithSymlinkStore, 'projects-v1'));
  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataWithSymlinkStore } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  const dataWithSymlinkManifest = path.join(base, 'with-symlink-manifest');
  mkdirSync(path.join(dataWithSymlinkManifest, 'projects-v1'), { recursive: true, mode: 0o700 });
  const dummyManifest = path.join(outsideTarget, 'outside-manifest.json');
  writeFileSync(dummyManifest, '{}', 'utf8');
  symlinkSync(dummyManifest, path.join(dataWithSymlinkManifest, 'projects-v1', 'workspace-v1.json'));
  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataWithSymlinkManifest } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );
});

test('preflightMcpDataDir rejects unwritable data dir and unwritable projects-v1 store', (t) => {
  const base = makeTempDir(t);
  const readOnlyDir = path.join(base, 'readonly-root');
  mkdirSync(readOnlyDir, { mode: 0o700 });
  chmodSync(readOnlyDir, 0o555);
  t.after(() => {
    try { chmodSync(readOnlyDir, 0o700); } catch { /* ignore cleanup error */ }
  });

  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: readOnlyDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_WRITABLE',
  );

  const writableRoot = path.join(base, 'writable-root');
  const readOnlyStore = path.join(writableRoot, 'projects-v1');
  mkdirSync(readOnlyStore, { recursive: true, mode: 0o700 });
  chmodSync(readOnlyStore, 0o555);
  t.after(() => {
    try { chmodSync(readOnlyStore, 0o700); } catch { /* ignore cleanup error */ }
  });

  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: writableRoot } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_WRITABLE',
  );
});

test('preflightMcpDataDir rejects group/world (0o077) permission bits on data dir, child dirs, and workspace-v1.json', (t) => {
  const base = makeTempDir(t);

  for (const mode of [0o755, 0o750, 0o705]) {
    const looseRoot = path.join(base, `loose-root-${mode.toString(8)}`);
    mkdirSync(looseRoot, { mode: 0o700 });
    chmodSync(looseRoot, mode);
    assert.throws(
      () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: looseRoot } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
      `Expected DATA_DIR_NOT_PRIVATE for root mode ${mode.toString(8)}`,
    );
    assert.equal(lstatSync(looseRoot).mode & 0o777, mode, 'preflight must not chmod loose data root');
  }

  const looseChildRoot = path.join(base, 'loose-source-bytes');
  const looseBlobs = path.join(looseChildRoot, 'projects-v1', 'source-bytes');
  mkdirSync(looseBlobs, { recursive: true, mode: 0o700 });
  chmodSync(looseBlobs, 0o750);
  assert.throws(
    () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: looseChildRoot } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
  );
  assert.equal(lstatSync(looseBlobs).mode & 0o777, 0o750);

  for (const manifestMode of [0o644, 0o640, 0o604]) {
    const looseManifestRoot = path.join(base, `loose-manifest-${manifestMode.toString(8)}`);
    const projectsRoot = path.join(looseManifestRoot, 'projects-v1');
    mkdirSync(projectsRoot, { recursive: true, mode: 0o700 });
    const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
    writeFileSync(manifestPath, '{}', { mode: 0o600 });
    chmodSync(manifestPath, manifestMode);
    assert.throws(
      () => preflightMcpDataDir({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: looseManifestRoot } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
      `Expected DATA_DIR_NOT_PRIVATE for manifest mode ${manifestMode.toString(8)}`,
    );
    assert.equal(lstatSync(manifestPath).mode & 0o777, manifestMode);
  }
});

test('startStdioMcpServer never binds transport on preflight failure and serves read-only tools under valid preflight', async (t) => {
  const base = makeTempDir(t);
  let transportCreated = false;
  await assert.rejects(
    () => startStdioMcpServer({
      env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: path.join(base, 'does-not-exist') },
      createTransport: () => {
        transportCreated = true;
        return InMemoryTransport.createLinkedPair()[1];
      },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND',
  );
  assert.equal(transportCreated, false);

  const validDir = makeTempDir(t, 'folioweave-mcp-valid-');
  const appRepository = await createLeasedTestProjectRepository(validDir);
  await appRepository.ensureInitialized();
  await releaseLeasedTestProjectRepository(appRepository);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: validDir },
    transport: serverTransport,
  });
  assert.equal(started.repository.isReadOnly, true);
  assert.equal(started.repository.accessMode, 'read-only');
  assert.ok(started.lease);
  assert.equal(existsSync(started.lease.lockPath), true);
  const client = new Client({ name: 'preflight-inmemory-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(tools, expectedReadOnlyTools);

  const listed = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listed.isError, undefined);
  const projects = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as Array<{ projectId: string }>;
  assert.ok(projects.length >= 1);

  const overview = await client.callTool({
    name: 'get_project_overview',
    arguments: { projectId: projects[0]!.projectId },
  });
  assert.equal(overview.isError, undefined);
  const overviewText = (overview.content as Array<{ text: string }>)[0]!.text;
  assert.equal(overviewText.includes('segments'), false);

  const formatted = formatPreflightError(new McpPreflightError('DATA_DIR_SYMLINK', 'Symlink blocked', 'env'));
  assert.deepEqual(formatted, {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'DATA_DIR_SYMLINK',
    message: 'Symlink blocked',
    envVar: 'FOLIOWEAVE_DATA_DIR',
    source: 'env',
    recoveryHint: 'Use a real directory path without symbolic links for FOLIOWEAVE_DATA_DIR.',
  });

  const redactedError = formatPreflightError(new Error('sensitive /private/internal/path error'));
  assert.deepEqual(redactedError, {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'MCP_INIT_FAILED',
    message: 'MCP server initialization failed.',
    envVar: 'FOLIOWEAVE_DATA_DIR',
    recoveryHint: 'Inspect the workspace manifest and runtime environment, then run `bun run folioweave-setup -- doctor`.',
  });
  assert.equal(redactedError.message.includes('sensitive'), false);

  const redactedString = formatPreflightError('raw-secret-token');
  assert.equal(redactedString.code, 'MCP_INIT_FAILED');
  assert.equal(redactedString.message, 'MCP server initialization failed.');
  assert.equal(redactedString.message.includes('raw-secret-token'), false);

  const leaseError = new LocalDataLeaseConflictError({
    code: 'EEXIST',
    lockPath: '/secret/workspace/.data.folioweave-active.lock',
    pid: 99999,
    hostname: 'secret-host',
    acquiredAt: '2026-12-26T00:00:00.000Z',
    status: 'parsed-json',
  });
  const redactedLease = formatPreflightError(leaseError);
  assert.equal(redactedLease.code, 'DATA_DIR_LEASE_CONFLICT');
  assert.equal(redactedLease.message.includes('/secret/workspace'), false);
  assert.equal(redactedLease.message.includes('99999'), false);
  assert.equal(redactedLease.message.includes('secret-host'), false);
});

test('stdio subprocess fails closed with structured stderr and zero stdout before transport binding on invalid FOLIOWEAVE_DATA_DIR', (t) => {
  const base = makeTempDir(t);
  const fileTarget = path.join(base, 'file-target');
  writeFileSync(fileTarget, 'not-a-directory', 'utf8');

  const outsideDir = makeTempDir(t, 'folioweave-mcp-sub-outside-');
  const symlinkEscape = path.join(base, 'symlink-escape');
  symlinkSync(outsideDir, symlinkEscape);

  const readOnlyDir = path.join(base, 'readonly-dir');
  mkdirSync(readOnlyDir, { mode: 0o700 });
  chmodSync(readOnlyDir, 0o555);
  t.after(() => {
    try { chmodSync(readOnlyDir, 0o700); } catch { /* ignore cleanup error */ }
  });

  const missingParent = path.join(base, 'missing-parent', 'data');

  const corruptRoot = path.join(base, 'corrupt-workspace');
  mkdirSync(path.join(corruptRoot, 'projects-v1'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(corruptRoot, 'projects-v1', 'source-bytes'), { mode: 0o700 });
  writeFileSync(path.join(corruptRoot, 'projects-v1', 'workspace-v1.json'), '{not-valid-json', { mode: 0o600 });

  const looseDir = path.join(base, 'loose-dir');
  mkdirSync(looseDir, { mode: 0o700 });
  chmodSync(looseDir, 0o755);

  const cases: Array<{ name: string; dataDir: string | undefined; expectedCode: string }> = [
    { name: 'unset FOLIOWEAVE_DATA_DIR with uninitialized HOME', dataDir: undefined, expectedCode: 'DATA_DIR_NOT_FOUND' },
    { name: 'empty string', dataDir: '', expectedCode: 'DATA_DIR_MALFORMED' },
    { name: 'relative path', dataDir: 'relative/data-dir', expectedCode: 'DATA_DIR_NOT_ABSOLUTE' },
    { name: 'traversal path', dataDir: `${base}/../escape`, expectedCode: 'DATA_DIR_MALFORMED' },
    { name: 'missing parent', dataDir: missingParent, expectedCode: 'DATA_DIR_NOT_FOUND' },
    { name: 'file instead of directory', dataDir: fileTarget, expectedCode: 'DATA_DIR_NOT_DIRECTORY' },
    { name: 'symlink escape', dataDir: symlinkEscape, expectedCode: 'DATA_DIR_SYMLINK' },
    { name: 'unwritable directory', dataDir: readOnlyDir, expectedCode: 'DATA_DIR_NOT_WRITABLE' },
    { name: 'world-readable directory', dataDir: looseDir, expectedCode: 'DATA_DIR_NOT_PRIVATE' },
    { name: 'corrupt workspace manifest', dataDir: corruptRoot, expectedCode: 'MCP_INIT_FAILED' },
  ];

  for (const testCase of cases) {
    const result = runStdioSubprocess({
      ...OPT_IN_ENV,
      HOME: base,
      FOLIOWEAVE_DATA_DIR: testCase.dataDir,
    });
    assert.notEqual(result.status, 0, `${testCase.name} should exit non-zero`);
    assert.equal(result.stdout, '', `${testCase.name} must not emit stdout before transport binding`);
    const parsed = parseStderrError(result.stderr);
    assert.equal(parsed.error, 'MCP_STDIO_PREFLIGHT_FAILED');
    assert.equal(parsed.envVar, 'FOLIOWEAVE_DATA_DIR');
    assert.equal(parsed.code, testCase.expectedCode, `${testCase.name} expected ${testCase.expectedCode}`);
    if (testCase.expectedCode === 'MCP_INIT_FAILED') {
      assert.equal(parsed.message, 'MCP server initialization failed.');
      assert.equal(parsed.message.includes('corrupt-workspace'), false);
    }
  }

  assert.equal(existsSync(path.join(base, 'missing-parent')), false);
});

test('stdio subprocess serves read-only MCP tools over stdio for a valid FOLIOWEAVE_DATA_DIR without mutating persisted state', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-e2e-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  const project = repo.createProject({
    name: 'Preflight Read-Only Project',
    publicationTitle: 'FolioWeave Preflight Journal',
  });
  const docxBuffer = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'synthetic-article.docx', docxBuffer, false);
  await releaseLeasedTestProjectRepository(repo);

  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
  const blobsDir = path.join(projectsRoot, 'source-bytes');
  const manifestBeforeHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');
  const blobsBefore = readdirSync(blobsDir).sort().map((name) => ({
    name,
    sha256: crypto.createHash('sha256').update(readFileSync(path.join(blobsDir, name))).digest('hex'),
  }));

  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || value === undefined) continue;
    childEnv[key] = value;
  }
  childEnv.FOLIOWEAVE_DATA_DIR = dataDir;
  childEnv[LEGACY_STDIO_OPT_IN_ENV_VAR] = '1';

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
    cwd: process.cwd(),
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-subprocess-client', version: '1.0.0' });

  await client.connect(transport);
  try {
    const discovered: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      discovered.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor && discovered.length < 512);
    const tools = discovered.sort();
    assert.deepEqual(tools, expectedReadOnlyTools);

    const listResponse = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(listResponse.isError, undefined);
    const listedProjects = JSON.parse((listResponse.content as Array<{ text: string }>)[0]!.text) as Array<{ projectId: string; name: string }>;
    const matched = listedProjects.find((item) => item.projectId === project.projectId);
    assert.ok(matched);
    assert.equal(matched.name, 'Preflight Read-Only Project');

    const overviewResponse = await client.callTool({
      name: 'get_project_overview',
      arguments: { projectId: project.projectId },
    });
    assert.equal(overviewResponse.isError, undefined);
    const overviewRaw = (overviewResponse.content as Array<{ text: string }>)[0]!.text;
    const overview = JSON.parse(overviewRaw) as {
      project: { projectId: string };
      files: Array<{ kind: string }>;
      counts: { articles: number };
    };
    assert.equal(overview.project.projectId, project.projectId);
    assert.equal(overview.files.length, 1);
    assert.equal(overview.files[0]!.kind, 'docx');
    assert.equal(overview.counts.articles, 1);
    assert.equal(overviewRaw.includes('segments'), false);
    assert.equal(overviewRaw.includes('synthetic-article.docx'), false);

    const badTool = await client.callTool({ name: 'run_command', arguments: { command: 'pwd' } });
    assert.equal(badTool.isError, true);

    const badProjectId = await client.callTool({ name: 'get_project_overview', arguments: { projectId: '../escape' } });
    assert.equal(badProjectId.isError, true);
  } finally {
    await client.close();
  }

  const manifestAfterHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');
  assert.equal(manifestAfterHash, manifestBeforeHash);
  const blobsAfter = readdirSync(blobsDir).sort().map((name) => ({
    name,
    sha256: crypto.createHash('sha256').update(readFileSync(path.join(blobsDir, name))).digest('hex'),
  }));
  assert.deepEqual(blobsAfter, blobsBefore, 'all MCP read tools preserve the source blob inventory and bytes');

  // Verify the subprocess released its cooperative local data lease on exit
  const postExitLease = await acquireLocalDataLease(dataDir, { createRoot: false, adjustRootPermissions: false });
  await postExitLease.release();
});

test('startStdioMcpServer acquires cooperative local data lease, fails closed on conflict without reading manifest, and releases on close/SIGTERM', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-lease-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  const blobsDir = path.join(projectsRoot, 'source-bytes');
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  // Write corrupt JSON: if lease conflict is checked before reading workspace-v1.json, we get DATA_DIR_LEASE_CONFLICT instead of MCP_INIT_FAILED.
  writeFileSync(path.join(projectsRoot, 'workspace-v1.json'), '{corrupt-manifest', { mode: 0o600 });

  const heldLease = await acquireLocalDataLease(dataDir, { createRoot: false, adjustRootPermissions: false });
  t.after(() => {
    heldLease.releaseSync();
  });

  await assert.rejects(
    () => startStdioMcpServer({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataDir } }),
    (error: unknown) => (
      error instanceof McpPreflightError
      && error.code === 'DATA_DIR_LEASE_CONFLICT'
      && !error.message.includes(heldLease.lockPath)
      && !error.message.includes(String(process.pid))
    ),
  );

  const conflictSubprocess = runStdioSubprocess({
    ...OPT_IN_ENV,
    HOME: dataDir,
    FOLIOWEAVE_DATA_DIR: dataDir,
  });
  assert.equal(conflictSubprocess.status, 1);
  assert.equal(conflictSubprocess.stdout, '');
  const conflictPayload = parseStderrError(conflictSubprocess.stderr);
  assert.equal(conflictPayload.code, 'DATA_DIR_LEASE_CONFLICT');
  assert.equal(conflictPayload.message.includes(heldLease.lockPath), false);
  assert.equal(conflictPayload.message.includes(String(process.pid)), false);

  await heldLease.release();

  // Startup failure after acquiring lease (corrupt manifest) must release the lease cleanly
  await assert.rejects(() => startStdioMcpServer({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataDir } }));
  assert.equal(existsSync(heldLease.lockPath), false, 'lease must be released on startup error');

  // Initialize a valid workspace and verify lease lifecycle on in-memory close and subprocess SIGTERM
  const validDir = makeTempDir(t, 'folioweave-mcp-lease-valid-');
  const appRepo = await createLeasedTestProjectRepository(validDir);
  await appRepo.ensureInitialized();
  await releaseLeasedTestProjectRepository(appRepo);

  const [, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: validDir },
    transport: serverTransport,
  });
  assert.ok(started.lease);
  assert.equal(existsSync(started.lease.lockPath), true);
  await assert.rejects(
    () => acquireLocalDataLease(validDir, { createRoot: false, adjustRootPermissions: false }),
    LocalDataLeaseConflictError,
  );
  await started.server.close();
  assert.equal(existsSync(started.lease.lockPath), false, 'lease must be released when server closes');

  // Subprocess SIGTERM releases lease cleanly
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || value === undefined) continue;
    childEnv[key] = value;
  }
  childEnv.FOLIOWEAVE_DATA_DIR = validDir;
  childEnv[LEGACY_STDIO_OPT_IN_ENV_VAR] = '1';

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lockPath = started.lease.lockPath;
  const deadline = Date.now() + 10_000;
  while (!existsSync(lockPath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(lockPath), true, 'subprocess must acquire lease while running');

  child.kill('SIGTERM');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  assert.equal(existsSync(lockPath), false, 'subprocess must release lease on SIGTERM');
});

test('stdio MCP initialization fails closed on an uninitialized workspace without creating storage or binding transport', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-uninitialized-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  let transportCreated = false;
  await assert.rejects(() => startStdioMcpServer({
    env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataDir },
    createTransport: () => {
      transportCreated = true;
      return InMemoryTransport.createLinkedPair()[1];
    },
  }), (error: unknown) => error instanceof McpPreflightError && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.equal(transportCreated, false);
  assert.equal(existsSync(projectsRoot), false);

  const orphanRoot = path.join(dataDir, 'orphan-projects-v1');
  const blobsDir = path.join(orphanRoot, 'source-bytes');
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  const orphan = path.join(blobsDir, 'file-deadbeef.blob');
  writeFileSync(orphan, Buffer.from('orphan synthetic bytes'), { mode: 0o600 });
  const before = readFileSync(orphan);
  const entriesBefore = readdirSync(blobsDir).sort();
  const readOnly = new ProjectRepository(orphanRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => readOnly.ensureInitialized(), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.deepEqual(readdirSync(blobsDir).sort(), entriesBefore);
  assert.deepEqual(readFileSync(orphan), before);
  assert.equal(existsSync(path.join(orphanRoot, 'workspace-v1.json')), false);
});

function snapshotSourceBytesInventory(blobsDir: string): {
  entries: Array<{ name: string; size: number; sha256: string }>;
  totalBytes: number;
} {
  const names = readdirSync(blobsDir).sort();
  const entries = names.map((name) => {
    const fullPath = path.join(blobsDir, name);
    const bytes = readFileSync(fullPath);
    return {
      name,
      size: bytes.byteLength,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  return { entries, totalBytes };
}

test('FW-STITCH-REF-004-R2 (a): fresh/uninitialized workspace startup fails closed without creating directories, seeding files, or repairing permissions', async (t) => {
  const freshDataDir = makeTempDir(t, 'folioweave-mcp-r2-fresh-');
  let transportCreated = false;
  await assert.rejects(
    () => startStdioMcpServer({
      env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: freshDataDir },
      createTransport: () => {
        transportCreated = true;
        return InMemoryTransport.createLinkedPair()[1];
      },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'WORKSPACE_NOT_INITIALIZED' && error.source === 'env',
  );
  assert.equal(transportCreated, false);
  assert.deepEqual(readdirSync(freshDataDir), []);
  assert.equal(existsSync(path.join(freshDataDir, 'projects-v1')), false);

  // Subprocess against the same fresh empty directory must also fail closed without mutating disk
  const subprocessResult = runStdioSubprocess({
    ...OPT_IN_ENV,
    HOME: freshDataDir,
    FOLIOWEAVE_DATA_DIR: freshDataDir,
  });
  assert.notEqual(subprocessResult.status, 0);
  assert.equal(subprocessResult.stdout, '');
  const payload = parseStderrError(subprocessResult.stderr);
  assert.equal(payload.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(payload.code, 'WORKSPACE_NOT_INITIALIZED');
  assert.deepEqual(readdirSync(freshDataDir), []);

  // Partial workspace: projects-v1 exists without source-bytes or workspace-v1.json
  const partialNoBlobsDir = makeTempDir(t, 'folioweave-mcp-r2-partial1-');
  mkdirSync(path.join(partialNoBlobsDir, 'projects-v1'), { mode: 0o700 });
  await assert.rejects(
    () => startStdioMcpServer({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: partialNoBlobsDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'WORKSPACE_NOT_INITIALIZED',
  );
  assert.deepEqual(readdirSync(path.join(partialNoBlobsDir, 'projects-v1')), []);

  // Partial workspace: projects-v1 and source-bytes exist without workspace-v1.json
  const partialNoManifestDir = makeTempDir(t, 'folioweave-mcp-r2-partial2-');
  mkdirSync(path.join(partialNoManifestDir, 'projects-v1', 'source-bytes'), { recursive: true, mode: 0o700 });
  await assert.rejects(
    () => startStdioMcpServer({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: partialNoManifestDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'WORKSPACE_NOT_INITIALIZED',
  );
  assert.deepEqual(readdirSync(path.join(partialNoManifestDir, 'projects-v1', 'source-bytes')), []);
  assert.equal(existsSync(path.join(partialNoManifestDir, 'projects-v1', 'workspace-v1.json')), false);

  // Loose permissions (0o755) on projects-v1 must fail closed without chmod permission repair
  const loosePermDir = makeTempDir(t, 'folioweave-mcp-r2-loose-');
  const looseProjectsRoot = path.join(loosePermDir, 'projects-v1');
  const appRepo = await createLeasedTestProjectRepository(loosePermDir);
  await appRepo.ensureInitialized();
  await releaseLeasedTestProjectRepository(appRepo);
  chmodSync(looseProjectsRoot, 0o755);
  t.after(() => {
    try { chmodSync(looseProjectsRoot, 0o700); } catch { /* ignore cleanup error */ }
  });

  await assert.rejects(
    () => startStdioMcpServer({ env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: loosePermDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
  );
  assert.equal(lstatSync(looseProjectsRoot).mode & 0o777, 0o755, 'MCP read-only startup must not chmod/repair directory permissions');
});

test('FW-STITCH-REF-004-R2 (b): opening an initialized workspace through MCP leaves manifest and blob inventory/bytes unchanged and blocks writes', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-r2-ro-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  const blobsDir = path.join(projectsRoot, 'source-bytes');
  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');

  const appRepo = await createLeasedTestProjectRepository(dataDir);
  await appRepo.ensureInitialized();
  const project = appRepo.createProject({
    name: 'R2 Immutable MCP Project',
    publicationTitle: 'FolioWeave R2 Journal',
  });
  const docxBuffer = await buildSyntheticDocxBuffer('simple-article');
  await appRepo.ingestBuffer(project.projectId, 'r2-article.docx', docxBuffer, false);

  // Plant an unreferenced .blob to confirm MCP neither deletes nor mutates historical/orphan storage
  writeFileSync(path.join(blobsDir, 'file-deadbeef.blob'), Buffer.alloc(128, 0x33), { mode: 0o600 });
  await releaseLeasedTestProjectRepository(appRepo);

  const manifestBytesBefore = readFileSync(manifestPath);
  const manifestHashBefore = crypto.createHash('sha256').update(manifestBytesBefore).digest('hex');
  const blobsBefore = snapshotSourceBytesInventory(blobsDir);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { ...OPT_IN_ENV, FOLIOWEAVE_DATA_DIR: dataDir },
    transport: serverTransport,
  });
  const client = new Client({ name: 'r2-readonly-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  assert.equal(started.repository.isReadOnly, true);

  // Existing MCP tool admission policy remains unchanged
  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(tools, expectedReadOnlyTools);
  assert.equal((await client.callTool({ name: 'run_command', arguments: { command: 'pwd' } })).isError, true);

  const listed = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listed.isError, undefined);
  const projects = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as Array<{ projectId: string }>;
  assert.ok(projects.some((item) => item.projectId === project.projectId));

  const overview = await client.callTool({
    name: 'get_project_overview',
    arguments: { projectId: project.projectId },
  });
  assert.equal(overview.isError, undefined);

  // Read-only repository rejects all direct write operations
  assert.throws(
    () => started.repository.createProject({ name: 'Blocked', publicationTitle: 'Blocked' }),
    /REPOSITORY_READ_ONLY/,
  );
  await assert.rejects(
    () => started.repository.ingestBuffer(project.projectId, 'blocked.docx', docxBuffer, false),
    /REPOSITORY_READ_ONLY/,
  );
  const existingPlan = started.repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  assert.throws(
    () => started.repository.saveIssuePlan({ ...existingPlan, version: existingPlan.version + 1 }),
    /REPOSITORY_READ_ONLY/,
  );

  // Manifest and blob inventory/bytes are completely unchanged
  const manifestBytesAfter = readFileSync(manifestPath);
  const manifestHashAfter = crypto.createHash('sha256').update(manifestBytesAfter).digest('hex');
  const blobsAfter = snapshotSourceBytesInventory(blobsDir);
  assert.equal(manifestHashAfter, manifestHashBefore);
  assert.equal(manifestBytesAfter.byteLength, manifestBytesBefore.byteLength);
  assert.deepEqual(blobsAfter, blobsBefore);
});

