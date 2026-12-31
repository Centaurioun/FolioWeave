import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildClientEnv,
  buildMcpLaunchSpec,
  checkPopplerTools,
  extractCodexFolioweaveSection,
  formatCodexTomlBlock,
  isSupportedNode22Version,
  mergeCodexTomlConfig,
  mergeJsonMcpConfig,
  resolveSupportedNode22Binary,
  writeSpaceSafeWrapperScript,
} from '../tools/client-setup.mjs';
import {
  parseSetupArgs,
  runDoctor,
  runDoctorFix,
  runSetup,
  runUninstall,
} from '../tools/setup-cli.ts';

async function withTempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createFakeNodeBinary(targetPath: string, versionOutput: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o755 });
  const script = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then',
    `  printf '%s\\n' ${JSON.stringify(versionOutput)}`,
    '  exit 0',
    'fi',
    'printf "fake-node:%s\\n" "$*"',
  ].join('\n');
  await writeFile(targetPath, script, { encoding: 'utf8', mode: 0o755 });
  await chmod(targetPath, 0o755);
}

async function createFakeInDesignBundle(appPath: string, version: string): Promise<void> {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  await mkdir(path.dirname(plistPath), { recursive: true });
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${version}</string>`,
    '</dict>',
    '</plist>',
  ].join('\n');
  await writeFile(plistPath, plist, 'utf8');
}

test('isSupportedNode22Version enforces >=22.23.3 <23', () => {
  assert.equal(isSupportedNode22Version('22.23.3'), true);
  assert.equal(isSupportedNode22Version('v22.24.0'), true);
  assert.equal(isSupportedNode22Version('22.23.2'), false);
  assert.equal(isSupportedNode22Version('22.22.9'), false);
  assert.equal(isSupportedNode22Version('23.0.0'), false);
  assert.equal(isSupportedNode22Version('26.12.1'), false);
  assert.equal(isSupportedNode22Version('invalid'), false);
});

test('resolveSupportedNode22Binary resolves Node 22 under paths with spaces and skips unsupported Node versions', async (t) => {
  const root = await withTempDir(t, 'fw-m10-node-');
  const badNode = path.join(root, 'homebrew', 'bin', 'node');
  const spaceNode = path.join(root, 'Library', 'Application Support', 'FolioWeave-Handoff', 'acb4b720', 'runtime', 'bin', 'node');
  await createFakeNodeBinary(badNode, 'v26.12.1');
  await createFakeNodeBinary(spaceNode, 'v22.23.3');

  const resolved = await resolveSupportedNode22Binary({
    currentExecPath: badNode,
    currentVersion: '26.12.1',
    homeDir: root,
    env: { PATH: path.dirname(badNode) },
  });

  assert.equal(resolved.nodePath, spaceNode);
  assert.equal(resolved.version, '22.23.3');
  assert.equal(resolved.containsSpaces, true);
});

test('buildMcpLaunchSpec and writeSpaceSafeWrapperScript handle paths with spaces without duplicating args', async (t) => {
  const root = await withTempDir(t, 'fw-m10-wrap-');
  const spacedNode = path.join(root, 'Application Support', 'node runtime', 'node');
  const spacedEntry = path.join(root, 'My Repo', 'mcp-stdio.mjs');
  await mkdir(path.dirname(spacedNode), { recursive: true });
  await symlink(process.execPath, spacedNode);
  await mkdir(path.dirname(spacedEntry), { recursive: true });
  await writeFile(spacedEntry, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n', 'utf8');

  // Without wrapper file: uses /bin/sh positional exec with shift 2
  const shLaunch = buildMcpLaunchSpec(spacedNode, spacedEntry);
  assert.equal(shLaunch.command, '/bin/sh');
  assert.equal(shLaunch.wrappedForSpaces, true);
  assert.equal(shLaunch.mode, 'sh-exec');
  assert.equal(shLaunch.args[3], spacedNode);
  assert.equal(shLaunch.args[4], spacedEntry);

  const shOut = execFileSync(shLaunch.command, [...shLaunch.args, '--check', 'two words'], { encoding: 'utf8', shell: false });
  assert.deepEqual(JSON.parse(shOut), ['--check', 'two words']);

  // With wrapper file in private space-free directory
  const binDir = path.join(root, 'private-ws', 'bin');
  await mkdir(path.dirname(binDir), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(binDir), 0o700);
  const wrapperPath = await writeSpaceSafeWrapperScript(path.join(binDir, 'folioweave-mcp'), spacedNode, spacedEntry);
  const wrapperStat = await stat(wrapperPath);
  assert.equal(wrapperStat.mode & 0o777, 0o700);

  const wrapperLaunch = buildMcpLaunchSpec(spacedNode, spacedEntry, { wrapperPath });
  assert.equal(wrapperLaunch.command, wrapperPath);
  assert.deepEqual(wrapperLaunch.args, []);
  const wrapperOut = execFileSync(wrapperLaunch.command, ['--flag-with-arg', 'space value'], { encoding: 'utf8', shell: false });
  assert.deepEqual(JSON.parse(wrapperOut), ['--flag-with-arg', 'space value']);
});

test('mergeJsonMcpConfig and mergeCodexTomlConfig preserve unrelated servers and create backups', async (t) => {
  const root = await withTempDir(t, 'fw-m10-mcp-merge-');
  const jsonPath = path.join(root, 'claude.json');
  const tomlPath = path.join(root, 'config.toml');

  await writeFile(jsonPath, JSON.stringify({
    theme: 'dark',
    mcpServers: {
      unrelated: { command: '/usr/bin/env', args: ['echo'] },
    },
  }, null, 2));

  await writeFile(tomlPath, [
    'model = "gpt-5-codex"',
    '',
    '[mcp_servers.unrelated]',
    'command = "/usr/bin/env"',
    'args = ["echo"]',
    '',
    '[mcp_servers.folioweave]',
    'command = "/old/node"',
    'args = ["/old/entry.js"]',
    '',
    '[mcp_servers.folioweave.env]',
    'FOLIOWEAVE_DATA_DIR = "/old/dir"',
    '',
  ].join('\n'));

  const launch = { command: '/bin/sh', args: ['-c', 'n="$1"; e="$2"; shift 2; exec "$n" "$e" "$@"', 'folioweave-mcp', '/opt/node 22/node', '/repo/mcp-stdio.js'] };
  const env = { FOLIOWEAVE_DATA_DIR: '/tmp/ws', FOLIOWEAVE_LOCAL_MODE: 'auto', FOLIOWEAVE_AGENT_PROPOSALS: '1' };

  const jsonRes = await mergeJsonMcpConfig({ configPath: jsonPath, launch, env });
  assert.equal(jsonRes.changed, true);
  assert.ok(jsonRes.backupPath && existsSync(jsonRes.backupPath));
  const mergedJson = JSON.parse(await readFile(jsonPath, 'utf8'));
  assert.equal(mergedJson.theme, 'dark');
  assert.deepEqual(mergedJson.mcpServers.unrelated, { command: '/usr/bin/env', args: ['echo'] });
  assert.equal(mergedJson.mcpServers.folioweave.command, '/bin/sh');
  assert.equal(mergedJson.mcpServers.folioweave.env.FOLIOWEAVE_LOCAL_MODE, 'auto');

  const tomlRes = await mergeCodexTomlConfig({ configPath: tomlPath, launch, env });
  assert.equal(tomlRes.changed, true);
  assert.ok(tomlRes.backupPath && existsSync(tomlRes.backupPath));
  const mergedToml = await readFile(tomlPath, 'utf8');
  assert.match(mergedToml, /model = "gpt-5-codex"/);
  assert.match(mergedToml, /\[mcp_servers\.unrelated\]/);
  assert.equal(mergedToml.match(/\[mcp_servers\.folioweave\]/g)?.length, 1);
  const parsedCodex = extractCodexFolioweaveSection(mergedToml);
  assert.equal(parsedCodex.configured, true);
  assert.equal(parsedCodex.command, '/bin/sh');
  assert.equal(parsedCodex.env.FOLIOWEAVE_DATA_DIR, '/tmp/ws');
  assert.equal(parsedCodex.env.FOLIOWEAVE_LOCAL_MODE, 'auto');
  assert.match(formatCodexTomlBlock(launch, env), /FOLIOWEAVE_LOCAL_MODE = "auto"/);

  // Symlinked config target must be refused
  const symlinkCfg = path.join(root, 'symlink-claude.json');
  await symlink(jsonPath, symlinkCfg);
  await assert.rejects(
    () => mergeJsonMcpConfig({ configPath: symlinkCfg, launch, env }),
    /symlinked/,
  );
});

test('buildClientEnv sets auto/manual/read-only modes and rejects overlapping FOLIOWEAVE_INBOX_DIR', async (t) => {
  const root = await withTempDir(t, 'fw-m10-env-');
  const workspace = path.join(root, 'workspace');
  const insideInbox = path.join(workspace, 'inbox');
  const outsideInbox = path.join(root, 'inbox');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await chmod(workspace, 0o700);
  await mkdir(insideInbox, { recursive: true, mode: 0o755 });
  await mkdir(outsideInbox, { recursive: true, mode: 0o755 });

  const autoEnv = await buildClientEnv(workspace, 'auto', outsideInbox);
  assert.equal(autoEnv.FOLIOWEAVE_LOCAL_MODE, 'auto');
  assert.equal(autoEnv.FOLIOWEAVE_AGENT_PROPOSALS, '1');
  assert.equal(autoEnv.FOLIOWEAVE_INBOX_DIR, outsideInbox);

  const manualEnv = await buildClientEnv(workspace, 'manual', outsideInbox);
  assert.equal(manualEnv.FOLIOWEAVE_LOCAL_MODE, 'manual');
  assert.equal(manualEnv.FOLIOWEAVE_AGENT_PROPOSALS, '1');

  const proposalsEnv = await buildClientEnv(workspace, 'proposals', outsideInbox);
  assert.equal(proposalsEnv.FOLIOWEAVE_LOCAL_MODE, 'manual');
  assert.equal(proposalsEnv.FOLIOWEAVE_AGENT_PROPOSALS, '1');

  const readOnlyEnv = await buildClientEnv(workspace, 'read-only', outsideInbox);
  assert.equal(readOnlyEnv.FOLIOWEAVE_LOCAL_MODE, undefined);
  assert.equal(readOnlyEnv.FOLIOWEAVE_AGENT_PROPOSALS, '0');

  await assert.rejects(
    () => buildClientEnv(workspace, 'auto', insideInbox),
    /ayrı tutun/,
  );
});

test('parseSetupArgs parses setup, doctor --fix, uninstall, and rejects invalid flags', () => {
  const doctorOpts = parseSetupArgs(['doctor', '--fix', '--json', '--data-dir', '/tmp/fw']);
  assert.equal(doctorOpts.command, 'doctor');
  assert.equal(doctorOpts.fix, true);
  assert.equal(doctorOpts.json, true);
  assert.equal(doctorOpts.dataDir, '/tmp/fw');

  const setupOpts = parseSetupArgs(['setup', '--client', 'claude-code,codex', '--mode', 'auto', '--with-sample', '--install-skills']);
  assert.equal(setupOpts.command, 'setup');
  assert.deepEqual(setupOpts.clients, ['claude-code', 'codex']);
  assert.equal(setupOpts.mode, 'auto');
  assert.equal(setupOpts.withSample, true);
  assert.equal(setupOpts.installSkills, true);

  assert.throws(() => parseSetupArgs(['unknown-cmd']));
  assert.throws(() => parseSetupArgs(['setup', '--mode', 'invalid']));
  assert.throws(() => parseSetupArgs(['setup', '--data-dir']));
});

test('checkPopplerTools verifies all 4 Poppler binaries and runDoctor discovers multiple InDesign versions', async (t) => {
  const root = await withTempDir(t, 'fw-m10-doctor-');
  const popplerDir = path.join(root, 'poppler-bin');
  await mkdir(popplerDir, { recursive: true });
  for (const bin of ['pdftotext', 'pdffonts', 'pdfinfo', 'pdftoppm']) {
    const binPath = path.join(popplerDir, bin);
    await writeFile(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(binPath, 0o755);
  }
  const popplerCheck = await checkPopplerTools([popplerDir]);
  assert.equal(popplerCheck.ok, true);
  assert.deepEqual(popplerCheck.missing, []);

  // Multi-version Adobe InDesign discovery without hardcoded single year
  const appsDir = path.join(root, 'Applications');
  if (process.platform === 'darwin') {
    await createFakeInDesignBundle(path.join(appsDir, 'Adobe InDesign 2026', 'Adobe InDesign 2026.app'), '21.0.0');
    await createFakeInDesignBundle(path.join(appsDir, 'Adobe InDesign 2027.app'), '22.1.0');
  }

  const report = await runDoctor({
    ...parseSetupArgs(['doctor', '--json']),
    dataDir: path.join(root, 'missing-ws'),
    homeDir: root,
    applicationRoots: [appsDir],
    popplerSearchDirs: [popplerDir],
  });

  assert.equal(report.poppler.ok, true);
  if (process.platform === 'darwin') {
    assert.equal(report.indesign.ok, true);
    assert.equal(report.indesign.count, 2);
    assert.equal(report.indesign.selectedDefault?.name, 'Adobe InDesign 2027');
    assert.equal(report.indesign.selectedDefault?.version, '22.1.0');
    assert.equal(report.indesign.installations.length, 2);
  }
  assert.equal(report.workspace.ok, false);
  assert.ok(report.issues.some((issue) => issue.id === 'workspace-uninitialized' && issue.fixable));
});

test('runSetup, runDoctorFix, and runUninstall work end-to-end in isolated clean environment', async (t) => {
  const root = await withTempDir(t, 'fw-m10-e2e-');
  const dataDir = path.join(root, 'clean-workspace');
  const inboxDir = path.join(root, 'clean-inbox');
  const homeDir = path.join(root, 'fake-home');
  const claudeDesktopCfg = path.join(homeDir, 'Claude', 'claude_desktop_config.json');
  const claudeCodeCfg = path.join(homeDir, '.claude.json');
  const codexCfg = path.join(homeDir, '.codex', 'config.toml');
  const claudeSkills = path.join(homeDir, '.claude', 'skills');
  const codexSkills = path.join(homeDir, '.codex', 'skills');
  await mkdir(homeDir, { recursive: true });
  await mkdir(inboxDir, { recursive: true });
  await mkdir(path.join(claudeSkills, 'unrelated-skill'), { recursive: true });
  await writeFile(path.join(claudeSkills, 'unrelated-skill', 'SKILL.md'), '# Keep me\n', 'utf8');

  // Seed Node 22 under space-containing path to exercise space-safe MCP wrapper end-to-end
  const spacedNode = path.join(homeDir, 'Library', 'Application Support', 'FolioWeave-Handoff', 'test', 'runtime', 'bin', 'node');
  await createFakeNodeBinary(spacedNode, 'v22.23.3');

  const baseOpts = {
    ...parseSetupArgs([
      'setup',
      '--mode', 'auto',
      '--client', 'all',
      '--with-sample',
      '--install-skills',
      '--skip-build',
      '--json',
    ]),
    dataDir,
    inboxDir,
    homeDir,
    preferredNode: spacedNode,
    claudeDesktopConfigPath: claudeDesktopCfg,
    claudeCodeConfigPath: claudeCodeCfg,
    codexConfigPath: codexCfg,
    skillsTargets: [claudeSkills, codexSkills],
  };

  // Dry-run leaves workspace uncreated
  const dryRes = await runSetup({ ...baseOpts, dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(existsSync(dataDir), false);

  // Actual clean setup
  const setupRes = await runSetup(baseOpts);
  const setupDoctor = setupRes.doctor as Awaited<ReturnType<typeof runDoctor>>;
  assert.equal(setupDoctor.workspace.ok, true);
  assert.equal(setupDoctor.workspace.permissionsOk, true);
  assert.equal(setupDoctor.workspace.manifestExists, true);
  assert.equal(setupDoctor.workspace.authorityExists, true);
  assert.equal(setupDoctor.workspace.approvalKeyExists, true);
  assert.ok(setupDoctor.workspace.sampleProjectCount >= 1);
  assert.equal((await stat(dataDir)).mode & 0o777, 0o700);

  // Sample inbox populated outside workspace
  assert.equal(existsSync(path.join(inboxDir, 'sample_reference_layout.idml')), true);
  assert.equal(existsSync(path.join(inboxDir, 'sample_editorial_article.docx')), true);

  // Space-safe wrapper generated & MCP configs wired
  const wrapperPath = path.join(dataDir, 'bin', 'folioweave-mcp');
  assert.equal(existsSync(wrapperPath), true);
  const wrapperContent = await readFile(wrapperPath, 'utf8');
  assert.match(wrapperContent, /Application Support/);

  // Note: mcp-stdio.js may not be built yet if run before npm run build; validate MCP env & wrapper structure
  const claudeJson = JSON.parse(await readFile(claudeCodeCfg, 'utf8'));
  assert.equal(claudeJson.mcpServers.folioweave.command, wrapperPath);
  assert.equal(claudeJson.mcpServers.folioweave.env.FOLIOWEAVE_LOCAL_MODE, 'auto');
  assert.equal(claudeJson.mcpServers.folioweave.env.FOLIOWEAVE_DATA_DIR, dataDir);

  const codexToml = await readFile(codexCfg, 'utf8');
  const codexSection = extractCodexFolioweaveSection(codexToml);
  assert.equal(codexSection.command, wrapperPath);
  assert.equal(codexSection.env.FOLIOWEAVE_LOCAL_MODE, 'auto');

  // Skills installed alongside existing unrelated skill
  assert.equal(existsSync(path.join(claudeSkills, 'folioweave-issue-production', 'SKILL.md')), true);
  assert.equal(existsSync(path.join(codexSkills, 'folioweave-editorial-qc', 'SKILL.md')), true);
  assert.equal(existsSync(path.join(claudeSkills, 'unrelated-skill', 'SKILL.md')), true);

  // doctor --fix repairs a tampered workspace permission or stale MCP entry
  await chmod(dataDir, 0o755);
  const fixRes = await runDoctorFix(baseOpts);
  const afterDoctor = fixRes.doctor as Awaited<ReturnType<typeof runDoctor>>;
  assert.equal(afterDoctor.workspace.permissionsOk, true);
  assert.equal((await lstat(dataDir)).mode & 0o777, 0o700);

  // Explicit --mode manual sets FOLIOWEAVE_LOCAL_MODE='manual' and is reported accurately by doctor
  const manualRes = await runSetup({ ...baseOpts, mode: 'manual' });
  const manualDoctor = manualRes.doctor as Awaited<ReturnType<typeof runDoctor>>;
  const manualClaudeJson = JSON.parse(await readFile(claudeCodeCfg, 'utf8'));
  assert.equal(manualClaudeJson.mcpServers.folioweave.env.FOLIOWEAVE_LOCAL_MODE, 'manual');
  assert.equal(manualClaudeJson.mcpServers.folioweave.env.FOLIOWEAVE_AGENT_PROPOSALS, '1');
  const manualCodexSection = extractCodexFolioweaveSection(await readFile(codexCfg, 'utf8'));
  assert.equal(manualCodexSection.env.FOLIOWEAVE_LOCAL_MODE, 'manual');
  assert.equal(manualDoctor.mcpClients.every((c) => c.mode === 'manual'), true);

  // Uninstall removes MCP & FolioWeave skills while preserving workspace & unrelated skills
  const uninstallRes = await runUninstall({
    ...baseOpts,
    command: 'uninstall',
  });
  assert.equal(uninstallRes.workspacePreserved, true);
  assert.equal(existsSync(dataDir), true);
  assert.equal(existsSync(path.join(claudeSkills, 'folioweave-issue-production')), false);
  assert.equal(existsSync(path.join(claudeSkills, 'unrelated-skill', 'SKILL.md')), true);
  const cleanedClaudeJson = JSON.parse(await readFile(claudeCodeCfg, 'utf8'));
  assert.equal(cleanedClaudeJson.mcpServers.folioweave, undefined);

  // Purge refuses without explicit --confirm-delete-workspace
  await assert.rejects(
    () => runUninstall({ ...baseOpts, command: 'uninstall', purgeWorkspace: true }),
    /confirm-delete-workspace/,
  );

  // Explicit confirmation purges workspace
  const purgeRes = await runUninstall({
    ...baseOpts,
    command: 'uninstall',
    purgeWorkspace: true,
    confirmDeleteWorkspace: true,
  });
  assert.equal(purgeRes.workspacePreserved, false);
  assert.equal(existsSync(dataDir), false);
});
