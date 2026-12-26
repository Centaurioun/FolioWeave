import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('package.json compiles all six production/operator bundles with esbuild, excludes build tools from production dependencies, and classifies source-only scripts', () => {
  const pkg = JSON.parse(readRepoFile('package.json')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  assert.equal(pkg.scripts.start, 'NODE_ENV=production node dist-server/server.js');
  assert.equal(pkg.scripts['mcp:stdio'], 'node dist-server/mcp-stdio.js');
  assert.equal(pkg.scripts['mcp:stdio:dev'], 'tsx src/server/mcp/stdio.ts');
  assert.equal(pkg.scripts['backup:local'], 'node dist-server/local-backup.js');
  assert.equal(pkg.scripts['authority:provision'], 'node dist-server/provision-execution-authority.js');
  assert.equal(pkg.scripts['native:recover'], 'node dist-server/run-coordinated-recovery.js');
  assert.equal(pkg.scripts['native:approval-key:init'], 'node dist-server/init-native-approval-key.js');
  assert.match(pkg.scripts.build, /vite build/);
  assert.match(pkg.scripts.build, /\b(?:npm|bun) run build:server\b/, 'build must invoke build:server');

  const expectedBundles: ReadonlyArray<readonly [string, string]> = [
    ['server.ts', 'dist-server/server.js'],
    ['src/server/mcp/stdio.ts', 'dist-server/mcp-stdio.js'],
    ['tools/local-backup.ts', 'dist-server/local-backup.js'],
    ['tools/native-inspector/provision-execution-authority.ts', 'dist-server/provision-execution-authority.js'],
    ['tools/native-inspector/run-coordinated-recovery.ts', 'dist-server/run-coordinated-recovery.js'],
    ['tools/native-inspector/init-native-approval-key.ts', 'dist-server/init-native-approval-key.js'],
  ];

  for (const [entry, outfile] of expectedBundles) {
    const escapedEntry = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedOutfile = outfile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`esbuild ${escapedEntry} .*--packages=external .*--outfile=${escapedOutfile}`);
    assert.match(pkg.scripts['build:server'], pattern, `build:server must compile ${entry} to ${outfile}`);
  }

  // Every package.json script must be explicitly classified as either a compiled
  // production/operator entrypoint or a source-only/dev-only script.
  const productionScripts = new Set([
    'start',
    'mcp:stdio',
    'backup:local',
    'authority:provision',
    'native:recover',
    'native:approval-key:init',
  ]);
  const sourceOnlyDevScripts = new Set([
    'dev',
    'mcp:stdio:dev',
    'build:server',
    'build',
    'clean',
    'hygiene:check',
    'lint',
    'test',
    'e2e',
    'pilot:preflight',
    'pilot:prepare',
    'pilot:activate',
    'goal-a:inspect-native',
  ]);

  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (productionScripts.has(name)) {
      assert.doesNotMatch(command, /\btsx\b/, `production script "${name}" must not invoke tsx`);
      assert.match(command, /\bnode dist-server\/.+\.js\b/, `production script "${name}" must execute a compiled dist-server bundle`);
    } else {
      assert.ok(
        sourceOnlyDevScripts.has(name),
        `package.json script "${name}" is unclassified; classify it as a compiled production/operator script or explicit source-only/dev-only script`,
      );
    }
  }

  assert.match(pkg.scripts.clean, /dist/);
  assert.match(pkg.scripts.clean, /dist-server/);

  for (const devOnlyPkg of ['tsx', 'vite', '@vitejs/plugin-react', '@tailwindcss/vite', 'esbuild']) {
    assert.equal(pkg.dependencies[devOnlyPkg], undefined, `${devOnlyPkg} must not be in production dependencies`);
    assert.ok(pkg.devDependencies[devOnlyPkg], `${devOnlyPkg} must remain in devDependencies`);
  }
});

test('bundled operator modules preserve asset path resolution and prevent spurious helper CLI execution', () => {
  const coordinatorClient = readRepoFile('tools/native-inspector/execution-coordinator-client.ts');
  assert.match(
    coordinatorClient,
    /basename\(fileURLToPath\(import\.meta\.url\)\)\s*===\s*['"]execution-coordinator-client\.ts['"]/,
    'execution-coordinator-client.ts must guard its CLI main() by filename so bundling into run-coordinated-recovery.js does not trigger it',
  );
  assert.match(
    coordinatorClient,
    /isDirectEntrypoint\(process\.argv\[1\],\s*import\.meta\.url\)/,
    'execution-coordinator-client.ts must use isDirectEntrypoint for symlink-safe direct execution detection',
  );

  const appleEventRunner = readRepoFile('packages/native-bridge/src/appleevent-runner.ts');
  assert.match(
    appleEventRunner,
    /path\.basename\(PACKAGE_DIR\)\s*===\s*['"]dist-server['"]/,
    'appleevent-runner.ts must resolve DEFAULT_WORKSPACE_ROOT cleanly when bundled into dist-server/',
  );

  const nativeChannelService = readRepoFile('src/server/native-channel-service.ts');
  assert.match(
    nativeChannelService,
    /path\.basename\(MODULE_DIR\)\s*===\s*['"]dist-server['"]/,
    'native-channel-service.ts must resolve CHANNEL_PLUGIN_PATH cleanly when bundled into dist-server/',
  );
});

test('compiled operator and mcp:stdio bundles run on plain node, forward arguments, preserve exit status, and enforce non-mutating guards (including via symlinked paths)', () => {
  const rawTempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-prod-cli-'));
  const tempRoot = realpathSync(rawTempRoot);
  const symlinkParent = mkdtempSync(path.join(os.tmpdir(), 'folioweave-prod-cli-link-'));
  const symlinkedRoot = path.join(symlinkParent, 'linked-root');
  symlinkSync(tempRoot, symlinkedRoot);
  const esbuildBin = path.join(repoRoot, 'node_modules', '.bin', 'esbuild');

  try {
    writeFileSync(path.join(tempRoot, 'package.json'), '{"type":"module"}\n', 'utf8');
    symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tempRoot, 'node_modules'));

    const targets: ReadonlyArray<readonly [string, string]> = [
      ['src/server/mcp/stdio.ts', 'mcp-stdio.js'],
      ['tools/local-backup.ts', 'local-backup.js'],
      ['tools/native-inspector/provision-execution-authority.ts', 'provision-execution-authority.js'],
      ['tools/native-inspector/run-coordinated-recovery.ts', 'run-coordinated-recovery.js'],
      ['tools/native-inspector/init-native-approval-key.ts', 'init-native-approval-key.js'],
    ];

    for (const [entry, outName] of targets) {
      execFileSync(
        esbuildBin,
        [
          path.join(repoRoot, entry),
          '--bundle',
          '--platform=node',
          '--format=esm',
          '--packages=external',
          `--outfile=${path.join(tempRoot, outName)}`,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      );
    }

    // 1. backup:local rejects invalid arguments with usage error and exit code 1 (no filesystem mutation)
    const backupProbe = spawnSync(process.execPath, [path.join(tempRoot, 'local-backup.js'), '--invalid-arg'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(backupProbe.status, 1);
    assert.match(backupProbe.stderr, /Usage:/);

    // 2. authority:provision rejects missing explicit confirmation flag with exit code 1 (canonical and symlinked paths, e.g. macOS /var -> /private/var)
    for (const invocationRoot of [tempRoot, symlinkedRoot]) {
      const provisionProbe = spawnSync(
        process.execPath,
        [path.join(invocationRoot, 'provision-execution-authority.js'), '--data-root', tempRoot],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      assert.equal(provisionProbe.status, 1, `provision probe must exit 1 via ${invocationRoot}`);
      assert.match(provisionProbe.stderr, /--confirm-initialize-execution-authority/);
    }

    // 3. native:recover refuses missing explicit confirmation with exit code 1 (canonical and symlinked paths) and does not trigger execution-coordinator-client main()
    for (const invocationRoot of [tempRoot, symlinkedRoot]) {
      const recoverProbe = spawnSync(
        process.execPath,
        [path.join(invocationRoot, 'run-coordinated-recovery.js'), '--origin', 'http://127.0.0.1:3000'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      assert.equal(recoverProbe.status, 1, `recover probe must exit 1 via ${invocationRoot}`);
      assert.match(recoverProbe.stderr, /Coordinated recovery refused or remains uncertain/);
      assert.doesNotMatch(recoverProbe.stderr, /Usage: <execute\|status\|retire\|recover-reservation>/);
    }

    // 4. native:approval-key:init rejects missing data-root argument with usage error and exit code 2 (no key initialization or filesystem mutation)
    const approvalKeyProbe = spawnSync(process.execPath, [path.join(tempRoot, 'init-native-approval-key.js')], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(approvalKeyProbe.status, 2);
    assert.match(approvalKeyProbe.stderr, /Usage: bun run native:approval-key:init -- <private-data-root>/);

    // 5. mcp:stdio fails preflight cleanly with structured JSON and exit code 1 on non-existent data dir (no live MCP session)
    const missingDataDir = path.join(tempRoot, 'does-not-exist');
    const mcpProbe = spawnSync(process.execPath, [path.join(tempRoot, 'mcp-stdio.js')], {
      cwd: repoRoot,
      env: { ...process.env, FOLIOWEAVE_DATA_DIR: missingDataDir },
      encoding: 'utf8',
    });
    assert.equal(mcpProbe.status, 1);
    const mcpPayload = JSON.parse(mcpProbe.stderr.trim()) as { error: string; code: string };
    assert.equal(mcpPayload.error, 'MCP_STDIO_PREFLIGHT_FAILED');
    assert.equal(mcpPayload.code, 'DATA_DIR_NOT_FOUND');
  } finally {
    rmSync(symlinkParent, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('server.ts loads vite dynamically only outside production mode', () => {
  const serverSource = readRepoFile('server.ts');
  assert.doesNotMatch(serverSource, /^\s*import\s+.*from\s+['"]vite['"]/m);
  assert.match(serverSource, /if\s*\(\s*process\.env\.NODE_ENV\s*!==\s*['"]production['"]\s*\)\s*\{[\s\S]*?await import\(['"]vite['"]\)/);
});

test('index.html and src/index.css enforce offline local fonts with zero external Google Fonts CDN references', () => {
  const html = readRepoFile('index.html');
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/i);

  const css = readRepoFile('src/index.css');
  assert.doesNotMatch(css, /fonts\.googleapis\.com|fonts\.gstatic\.com|@import\s+url\(/i);
  assert.match(css, /--font-display:/);
  assert.match(css, /--font-sans:/);
  assert.match(css, /--font-mono:/);
});

test('src/main.tsx lazy-loads operator consoles and src/App.tsx imports split view modules directly', () => {
  const mainSource = readRepoFile('src/main.tsx');
  assert.doesNotMatch(mainSource, /^\s*import\s+\{\s*LocalPairingPage\s*\}/m);
  assert.doesNotMatch(mainSource, /^\s*import\s+\{\s*NativeDiscoveryOperatorConsole\s*\}/m);
  assert.match(mainSource, /lazy\(\(\)\s*=>\s*import\('\.\/components\/LocalPairingPage\.tsx'\)/);
  assert.match(mainSource, /lazy\(\(\)\s*=>\s*import\('\.\/components\/NativeDiscoveryOperatorConsole\.tsx'\)/);

  const appSource = readRepoFile('src/App.tsx');
  assert.doesNotMatch(appSource, /DesignDnaAndQualityViews\.tsx/);
  assert.match(appSource, /\.\/components\/DesignDnaView\.tsx/);
  assert.match(appSource, /\.\/components\/QualityControlView\.tsx/);
  assert.match(appSource, /\.\/components\/ExportView\.tsx/);
  assert.match(appSource, /\.\/components\/SettingsView\.tsx/);
});

test('vite.config.ts removes unused @ alias and configures manualChunks, and dist-server is excluded from git and tsc', () => {
  const viteConfig = readRepoFile('vite.config.ts');
  assert.doesNotMatch(viteConfig, /['"]@['"]\s*:/);
  assert.match(viteConfig, /manualChunks/);

  const gitignore = readRepoFile('.gitignore');
  assert.match(gitignore, /^dist-server\/$/m);

  const tsconfig = JSON.parse(readRepoFile('tsconfig.json')) as { exclude?: string[] };
  assert.ok(tsconfig.exclude?.includes('dist-server'), 'tsconfig.json must exclude dist-server');
});
