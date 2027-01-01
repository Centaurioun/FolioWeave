import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  extractCodexFolioweaveSection,
  mergeCodexTomlConfig,
  mergeJsonMcpConfig,
  removeFolioWeaveMcpEntry,
} from '../tools/client-setup.mjs';
import { parseSetupArgs, runDoctor, runDoctorFix, runSetup, runUninstall, type DoctorReport } from '../tools/setup-cli.ts';

async function isolated(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-p42-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'Test Home');
  const repoRoot = path.join(root, "Editör's checkout");
  const dataDir = path.join(root, 'workspace');
  const inboxDir = path.join(homeDir, 'Test Inbox');
  const codexConfigPath = path.join(homeDir, '.codex', 'config.toml');
  const claudeCodeConfigPath = path.join(homeDir, '.claude.json');
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(repoRoot, 'dist-server'), { recursive: true });
  const entry = path.join(repoRoot, 'dist-server', 'mcp-stdio.js');
  await writeFile(entry, 'process.stdout.write(JSON.stringify([process.env.FOLIOWEAVE_DATA_DIR, process.env.FOLIOWEAVE_INBOX_DIR, ...process.argv.slice(2)]));');
  const options = {
    ...parseSetupArgs(['setup', '--skip-build', '--client', 'claude-code,codex']),
    homeDir, dataDir, inboxDir, repoRoot, applicationRoots: [], popplerSearchDirs: [],
    claudeCodeConfigPath, codexConfigPath,
  };
  return { root, entry, options };
}

test('explicit --home isolates workspace, inbox and client detection from the invoking account', async (t) => {
  const { root, options } = await isolated(t);
  for (const key of ['FOLIOWEAVE_DATA_DIR', 'FOLIOWEAVE_INBOX_DIR']) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  process.env.FOLIOWEAVE_DATA_DIR = path.join(root, 'other-workspace');
  process.env.FOLIOWEAVE_INBOX_DIR = path.join(root, 'other-inbox');
  await mkdir(process.env.FOLIOWEAVE_INBOX_DIR, { mode: 0o700 });
  const result = await runSetup({
    ...options, dataDir: undefined, inboxDir: undefined, clients: ['detected'], dryRun: true,
  });
  const doctor = result.doctor as DoctorReport;
  assert.equal(doctor.dataDir, path.join(options.homeDir, '.local', 'share', 'folioweave'));
  assert.equal(doctor.inboxDir, null);
  assert.deepEqual(result.configuredClients, []);
  assert.equal(existsSync(doctor.dataDir), false);
});

test('setup validates directories and every selected config before creating files or writing samples', async (t) => {
  const { root, options } = await isolated(t);
  const { dataDir, repoRoot, codexConfigPath, claudeCodeConfigPath, inboxDir } = options;
  await assert.rejects(runSetup({ ...options, withSample: true, inboxDir: repoRoot }), /inbox/i);
  await assert.rejects(runSetup({ ...options, withSample: true, inboxDir: path.join(dataDir, 'inbox') }), /inbox/i);
  assert.equal(existsSync(dataDir), false);
  assert.equal(existsSync(path.join(repoRoot, 'sample_reference_layout.idml')), false);
  await mkdir(path.dirname(codexConfigPath), { mode: 0o700 });
  await writeFile(codexConfigPath, '[mcp_servers.test\n');
  await assert.rejects(runSetup({ ...options, withSample: true }), /TOML/);
  assert.equal(existsSync(claudeCodeConfigPath), false);
  assert.equal(existsSync(dataDir), false);
  const unsafe = path.join(root, 'link-target');
  await symlink(unsafe, path.join(inboxDir, 'sample_reference_layout.idml'));
  await runSetup({ ...options, clients: ['none'], withSample: true });
  assert.equal(existsSync(unsafe), false);
});

test('client launch, stale wrapper diagnosis and repair preserve individual modes and inboxes', async (t) => {
  const { options } = await isolated(t);
  const { dataDir, inboxDir, codexConfigPath, claudeCodeConfigPath } = options;
  const missing = await runDoctor(options);
  assert.ok(missing.issues.some((issue) => issue.id === 'mcp-codex-missing' && issue.severity === 'error'));
  await runSetup({ ...options, clients: ['codex'], mode: 'read-only' });
  await runSetup({ ...options, clients: ['claude-code'], mode: 'manual' });
  const codex = extractCodexFolioweaveSection(await readFile(codexConfigPath, 'utf8'));
  const claude = JSON.parse(await readFile(claudeCodeConfigPath, 'utf8')).mcpServers.folioweave;
  for (const launch of [codex, claude]) {
    const output = execFileSync(launch.command, [...launch.args, 'space value'], { env: launch.env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), [dataDir, inboxDir, 'space value']);
  }
  const wrapper = path.join(dataDir, 'bin', 'folioweave-mcp');
  await writeFile(wrapper, '#!/bin/sh\nexit 0\n');
  const repairOptions = { ...options, inboxDir: undefined, clients: [] };
  const stale = await runDoctor(repairOptions);
  assert.ok(stale.issues.some((issue) => issue.id === 'mcp-claude-code-stale' && issue.severity === 'error'));
  const repaired = (await runDoctorFix(repairOptions)).doctor as DoctorReport;
  const clients = repaired.mcpClients.filter((client) => client.configured);
  assert.deepEqual(clients.map((client) => [client.mode, client.commandValid]), [['manual', true], ['read-only', true]]);
  assert.equal(JSON.parse(await readFile(claudeCodeConfigPath, 'utf8')).mcpServers.folioweave.env.FOLIOWEAVE_INBOX_DIR, inboxDir);
  assert.equal(extractCodexFolioweaveSection(await readFile(codexConfigPath, 'utf8')).env.FOLIOWEAVE_INBOX_DIR, inboxDir);
  const repeat = await runSetup({ ...options, inboxDir: undefined });
  assert.deepEqual((repeat.configuredClients as { changed: boolean }[]).map(({ changed }) => changed), [false, false]);
  assert.equal(existsSync(path.join(dataDir, 'native-approval-hmac.key')), false);
});

test('Codex merge and removal preserve neighboring tables and ignore header-like text in strings', async (t) => {
  const { root } = await isolated(t);
  const configPath = path.join(root, 'config.toml');
  const unrelated = [
    'instructions = """',
    '[mcp_servers.folioweave]',
    'keep this literal',
    '"""',
    '[mcp_servers.other] # existing',
    'command = "other"',
    '[[hooks.match]]',
    'name = "preserve"',
  ].join('\n');
  const existing = [
    '[mcp_servers."folioweave"] # old',
    'command = "obsolete"',
    '[mcp_servers.folioweave.env]',
    'FOLIOWEAVE_DATA_DIR = "/old"',
  ].join('\n');
  await writeFile(configPath, unrelated.replace('[mcp_servers.other]', existing + '\n[mcp_servers.other]'));
  const spec = { configPath, launch: { command: '/bin/sh', args: ['new'] }, env: { FOLIOWEAVE_DATA_DIR: '/new' } };
  assert.equal((await mergeCodexTomlConfig(spec)).changed, true);
  const updated = await readFile(configPath, 'utf8');
  assert.ok(updated.includes(unrelated));
  assert.equal(extractCodexFolioweaveSection(updated).command, '/bin/sh');
  assert.equal((await mergeCodexTomlConfig(spec)).changed, false);
  assert.equal(await removeFolioWeaveMcpEntry('codex', configPath, false), true);
  assert.equal((await readFile(configPath, 'utf8')).trim(), unrelated);
  assert.equal(await removeFolioWeaveMcpEntry('codex', configPath, false), false);
});

test('malformed Claude settings and a damaged manifest fail closed without rewriting either file', async (t) => {
  const { options } = await isolated(t);
  const configPath = options.claudeCodeConfigPath;
  const raw = '{"mcpServers":["other"]}';
  await writeFile(configPath, raw);
  await assert.rejects(mergeJsonMcpConfig({ configPath, launch: { command: 'test', args: [] }, env: {} }), /mcpServers/);
  assert.equal(await readFile(configPath, 'utf8'), raw);
  await runSetup({ ...options, clients: ['none'] });
  const manifest = path.join(options.dataDir, 'projects-v1', 'workspace-v1.json');
  await writeFile(manifest, '{}');
  const result = await runDoctor(options);
  assert.equal(result.workspace.ok, false);
  assert.ok(result.issues.some((issue) => issue.id === 'workspace-invalid' && !issue.fixable));
  await assert.rejects(runDoctorFix(options), /manifest/);
  assert.ok(result.issues.some((issue) => issue.id === 'mcp-claude-code-invalid' && !issue.fixable));
  assert.equal(await readFile(manifest, 'utf8'), '{}');
});

test('targeted skill setup and removal leave other clients and local additions intact', async (t) => {
  const { options } = await isolated(t);
  const { homeDir, claudeCodeConfigPath, codexConfigPath } = options;
  const targeted = { ...options, repoRoot: undefined, clients: ['codex' as const], installSkills: true };
  await runSetup(targeted);
  const skill = path.join(homeDir, '.codex', 'skills', 'folioweave-issue-production');
  const local = path.join(skill, 'notes.md');
  assert.ok(existsSync(path.join(skill, 'SKILL.md')));
  assert.equal(existsSync(path.join(homeDir, '.claude')), false);
  await writeFile(local, 'local addition');
  await writeFile(claudeCodeConfigPath, '{"mcpServers":{"folioweave":{"command":"custom"}}}');
  await runUninstall(targeted);
  assert.equal(existsSync(path.join(skill, 'SKILL.md')), false);
  assert.equal(await readFile(local, 'utf8'), 'local addition');
  assert.equal(JSON.parse(await readFile(claudeCodeConfigPath, 'utf8')).mcpServers.folioweave.command, 'custom');
  assert.equal(extractCodexFolioweaveSection(await readFile(codexConfigPath, 'utf8')).configured, false);
});
