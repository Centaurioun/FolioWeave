import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkBunLockHygiene,
  checkDeclaredDependencies,
  checkModuleLocBudget,
  checkRuntimePins,
  checkScriptTargets,
  checkToolchainHygiene,
  countSourceLines,
  OVERSIZED_MODULE_LOC_BASELINE,
  parseJsonc,
  PRODUCTION_MODULE_MAX_LOC,
  RETIRED_SCRIPT_TARGET,
} from '../scripts/check-toolchain-hygiene.ts';

interface FixtureOverrides {
  packageJson?: Record<string, unknown>;
  bunLock?: string;
  nodeVersion?: string | null;
  bunVersion?: string | null;
  ciYml?: string | null;
  files?: Record<string, string>;
}

function createHygieneFixture(t: test.TestContext, overrides: FixtureOverrides = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'folioweave-hygiene-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const defaultPackageJson = {
    name: 'fixture-studio',
    private: true,
    packageManager: 'bun@1.4.0',
    engines: {
      node: '>=22.23.3 <23',
      bun: '1.4.0',
    },
    scripts: {
      dev: 'tsx server.ts',
      clean: 'rm -rf dist',
      'hygiene:check': 'tsx scripts/check-toolchain-hygiene.ts',
      lint: 'tsc --noEmit && tsx scripts/check-toolchain-hygiene.ts',
    },
    dependencies: {
      dotenv: '^17.2.3',
      express: '^4.21.2',
      react: '^19.0.1',
    },
    devDependencies: {
      '@axe-core/playwright': '4.14.0',
      '@playwright/test': '1.64.1',
      '@types/node': '^22.14.0',
      esbuild: '^0.28.0',
      tailwindcss: '^4.3.3',
      tsx: '^4.21.0',
      typescript: '^7.0.2',
    },
  };

  const defaultBunLock = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "fixture-studio",
    },
  },
  "packages": {
    "@esbuild/linux-x64": ["@esbuild/linux-x64@0.28.2", "", { "os": "linux", "cpu": "x64" }, "sha512-aaa"],
    "esbuild": ["esbuild@0.28.2", "", { "bin": { "esbuild": "bin/esbuild" } }, "sha512-bbb"],
    "tsx": ["tsx@4.23.15", "", { "dependencies": { "esbuild": "~0.28.0" } }, "sha512-ccc"],
  },
}
`;

  const defaultCiYml = `name: CI
jobs:
  verify:
    steps:
      - name: Setup Bun 1.4.0
        with:
          bun-version: '1.4.0'
      - name: Setup Node.js 22
        with:
          node-version: '22.23.3'
`;

  const defaultFiles: Record<string, string> = {
    'server.ts': "import 'dotenv/config';\nimport express from 'express';\nexport const app = express;\n",
    'src/App.tsx': "import React from 'react';\nexport const App = () => React.createElement('div');\n",
    'scripts/check-toolchain-hygiene.ts': 'export {};\n',
  };

  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify(overrides.packageJson ?? defaultPackageJson, null, 2)}\n`,
  );

  writeFileSync(join(root, 'bun.lock'), overrides.bunLock ?? defaultBunLock);

  if (overrides.nodeVersion !== null) {
    writeFileSync(join(root, '.node-version'), `${overrides.nodeVersion ?? '22.23.3'}\n`);
  }

  if (overrides.bunVersion !== null) {
    writeFileSync(join(root, '.bun-version'), `${overrides.bunVersion ?? '1.4.0'}\n`);
  }

  if (overrides.ciYml !== null) {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), overrides.ciYml ?? defaultCiYml);
  }

  const files = { ...defaultFiles, ...(overrides.files ?? {}) };
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, content);
  }

  return root;
}

test('clean fixture passes all four toolchain hygiene invariants and CLI exits 0', (t) => {
  const root = createHygieneFixture(t);
  const report = checkToolchainHygiene(root);
  assert.equal(report.ok, true, `unexpected issues: ${JSON.stringify(report.issues)}`);
  assert.deepEqual(report.issues, []);

  const cli = spawnSync(
    process.execPath,
    ['scripts/check-toolchain-hygiene.ts', root],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Toolchain hygiene check passed/);
});

test('parseJsonc strips trailing commas and comments without touching string values', () => {
  const parsed = parseJsonc<{ a: string; b: number[] }>(`{
    // comment
    "a": "hello, }", /* inline comment */
    "b": [1, 2,],
  }`);
  assert.deepEqual(parsed, { a: 'hello, }', b: [1, 2] });
});

test('fails when an unused dependency or devDependency is declared', (t) => {
  const root = createHygieneFixture(t, {
    packageJson: {
      name: 'fixture-studio',
      packageManager: 'bun@1.4.0',
      engines: { node: '>=22.23.3 <23', bun: '1.4.0' },
      scripts: { dev: 'tsx server.ts' },
      dependencies: {
        express: '^4.21.2',
        'unused-runtime-pkg': '^1.0.0',
      },
      devDependencies: {
        'unused-dev-pkg': '^2.0.0',
        tsx: '^4.21.0',
      },
    },
  });

  const report = checkToolchainHygiene(root);
  assert.equal(report.ok, false);
  const depIssues = report.issues.filter((issue) => issue.invariant === 'dependencies');
  assert.equal(depIssues.length, 2);
  assert.match(depIssues[0].message, /unused-runtime-pkg/);
  assert.match(depIssues[1].message, /unused-dev-pkg/);

  const cli = spawnSync(
    process.execPath,
    ['scripts/check-toolchain-hygiene.ts', root],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /unused-runtime-pkg/);
});

test('fails on bun.lock lockfileVersion drift, nested esbuild duplicates, and split esbuild versions', (t) => {
  const root = createHygieneFixture(t, {
    bunLock: `{
  "lockfileVersion": 1,
  "packages": {
    "esbuild": ["esbuild@0.25.12", "", {}, "sha512-old"],
    "tsx/esbuild": ["esbuild@0.28.2", "", {}, "sha512-new"],
  },
}
`,
  });

  const issues = checkBunLockHygiene(root);
  assert.ok(issues.some((i) => /lockfileVersion to be 2/.test(i.message)));
  assert.ok(issues.some((i) => /nested esbuild duplicate entries: tsx\/esbuild/.test(i.message)));
  assert.ok(issues.some((i) => /multiple esbuild versions \(0\.25\.12, 0\.28\.2\)/.test(i.message)));
});

test('fails on runtime pin drift across package.json, .node-version, .bun-version, and ci.yml', (t) => {
  const root = createHygieneFixture(t, {
    nodeVersion: '22.23.3',
    bunVersion: '1.4.0',
    packageJson: {
      name: 'fixture-studio',
      packageManager: 'bun@1.3.0',
      engines: { node: '>=20.0.0 <21', bun: '1.2.14' },
      scripts: { dev: 'tsx server.ts' },
      dependencies: { express: '^4.21.2' },
    },
    ciYml: `jobs:
  verify:
    steps:
      - with:
          bun-version: '1.3.9'
      - with:
          node-version: '22.20.0'
`,
  });

  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const issues = checkRuntimePins(root, manifest);
  assert.ok(issues.some((i) => /packageManager/.test(i.message)));
  assert.ok(issues.some((i) => /engines\.bun/.test(i.message)));
  assert.ok(issues.some((i) => /engines\.node/.test(i.message)));
  assert.ok(issues.some((i) => /ci\.yml bun-version/.test(i.message)));
  assert.ok(issues.some((i) => /ci\.yml node-version/.test(i.message)));
});

test('fails when a script references a missing file or the retired native publishing CLI', (t) => {
  const root = createHygieneFixture(t, {
    files: {
      [RETIRED_SCRIPT_TARGET]: 'throw new Error("EXECUTION_AUTHORITY_REQUIRED");\n',
    },
    packageJson: {
      name: 'fixture-studio',
      packageManager: 'bun@1.4.0',
      engines: { node: '>=22.23.3 <23', bun: '1.4.0' },
      scripts: {
        broken: 'tsx scripts/does-not-exist.ts',
        staleClean: 'rm -rf dist server.js',
        'native:publish': `tsx ${RETIRED_SCRIPT_TARGET}`,
      },
      dependencies: { express: '^4.21.2' },
    },
  });

  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const issues = checkScriptTargets(root, manifest);
  assert.ok(issues.some((i) => /broken.*missing file "scripts\/does-not-exist\.ts"/.test(i.message)));
  assert.ok(issues.some((i) => /staleClean.*missing file "server\.js"/.test(i.message)));
  assert.ok(issues.some((i) => /native:publish.*retired CLI/.test(i.message)));
});

test('fails when a new non-test production TS/TSX module exceeds the 1,000-LOC budget', (t) => {
  const oversizedContent = `${Array.from({ length: PRODUCTION_MODULE_MAX_LOC + 1 }, (_, i) => `export const line_${i} = ${i};`).join('\n')}\n`;
  const root = createHygieneFixture(t, {
    files: {
      'src/oversized-new-module.ts': oversizedContent,
      'tests/large-fixture.test.ts': oversizedContent,
      'src/ignored-unit.spec.tsx': oversizedContent,
    },
  });

  const issues = checkModuleLocBudget(root);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.invariant, 'module-loc-budget');
  assert.match(issues[0]!.message, /src\/oversized-new-module\.ts/);
  assert.match(issues[0]!.message, /1001 LOC/);

  const cli = spawnSync(
    process.execPath,
    ['scripts/check-toolchain-hygiene.ts', root],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /\[module-loc-budget\].*src\/oversized-new-module\.ts/);
});

test('fails when an allowlisted oversized module exceeds its baseline ceiling and passes at ceiling', (t) => {
  const baselineCeiling = PRODUCTION_MODULE_MAX_LOC + 25;
  const atCeilingContent = `${Array.from({ length: baselineCeiling }, (_, i) => `export const ok_${i} = ${i};`).join('\n')}\n`;
  const regressedContent = `${Array.from({ length: baselineCeiling + 1 }, (_, i) => `export const reg_${i} = ${i};`).join('\n')}\n`;
  const root = createHygieneFixture(t, {
    files: {
      'src/legacy-ok.ts': atCeilingContent,
      'src/legacy-regressed.tsx': regressedContent,
    },
  });

  const customBaseline = {
    'src/legacy-ok.ts': baselineCeiling,
    'src/legacy-regressed.tsx': baselineCeiling,
  };
  const issues = checkModuleLocBudget(root, customBaseline);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.invariant, 'module-loc-budget');
  assert.match(issues[0]!.message, /src\/legacy-regressed\.tsx/);
  assert.match(issues[0]!.message, /exceeding its recorded baseline ceiling/);
});

test('repository manifest, runtime pins, script targets, and module LOC budgets pass', () => {
  const repoRoot = process.cwd();
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

  assert.deepEqual(checkDeclaredDependencies(repoRoot, manifest), []);
  assert.deepEqual(checkRuntimePins(repoRoot, manifest), []);
  assert.deepEqual(checkScriptTargets(repoRoot, manifest), []);
  assert.deepEqual(checkModuleLocBudget(repoRoot), []);

  assert.equal(
    'packages/native-bridge/src/native-publishing-engine.ts' in OVERSIZED_MODULE_LOC_BASELINE,
    false,
    'native-publishing-engine.ts must be removed from the oversized baseline list',
  );
  const engineLoc = countSourceLines(
    readFileSync(join(repoRoot, 'packages/native-bridge/src/native-publishing-engine.ts'), 'utf8'),
  );
  assert.ok(engineLoc < 400, `Expected native-publishing-engine.ts < 400 LOC, got ${engineLoc}`);

  for (const retiredPath of [
    'src/components/DesignDnaAndQualityViews.tsx',
    'src/hooks/useFolioWeaveWorkbench.ts',
  ]) {
    assert.equal(
      retiredPath in OVERSIZED_MODULE_LOC_BASELINE,
      false,
      `${retiredPath} must be removed from the oversized baseline list`,
    );
  }

  for (const splitModulePath of [
    'src/components/DesignDnaAndQualityViews.tsx',
    'src/components/r25/DesignDnaWorkspaceView.tsx',
    'src/components/r25/DesignOverrideAndRecommendationsPanel.tsx',
    'src/components/r25/DesignReviewHeaderAndAlerts.tsx',
    'src/components/r25/DesignReviewLists.tsx',
    'src/components/r25/ExportDetailPanels.tsx',
    'src/components/r25/ExportWorkspaceView.tsx',
    'src/components/r25/QualityControlPanel.tsx',
    'src/components/r25/SettingsDetailView.tsx',
    'src/components/r25/qualityIndicators.ts',
    'src/hooks/useFolioWeaveWorkbench.ts',
    'src/hooks/r27/useDesignDnaLifecycle.ts',
    'src/hooks/r27/useProjectLoader.ts',
    'src/hooks/r27/useWorkbenchOperations.ts',
    'src/hooks/r27/workbenchMetadata.ts',
    'src/hooks/r27/workspaceSelection.ts',
    'src/hooks/r27/workspaceSessionController.ts',
  ]) {
    const moduleLoc = countSourceLines(readFileSync(join(repoRoot, splitModulePath), 'utf8'));
    assert.ok(
      moduleLoc <= PRODUCTION_MODULE_MAX_LOC,
      `Expected ${splitModulePath} <= ${PRODUCTION_MODULE_MAX_LOC} LOC, got ${moduleLoc}`,
    );
  }
});

test('entry routes, split views, and Vite vendor chunking stay decoupled', () => {
  const repoRoot = process.cwd();
  const mainSource = readFileSync(join(repoRoot, 'src/main.tsx'), 'utf8');
  assert.doesNotMatch(mainSource, /^\s*import\s+.*from\s+['"]\.\/App\.tsx['"]/m);
  assert.doesNotMatch(mainSource, /^\s*import\s+.*from\s+['"]\.\/components\/LocalPairingPage\.tsx['"]/m);
  assert.doesNotMatch(mainSource, /^\s*import\s+.*from\s+['"]\.\/components\/NativeDiscoveryOperatorConsole\.tsx['"]/m);
  assert.match(mainSource, /import\(['"]\.\/App\.tsx['"]\)/);
  assert.match(mainSource, /import\(['"]\.\/components\/LocalPairingPage\.tsx['"]\)/);
  assert.match(mainSource, /import\(['"]\.\/components\/NativeDiscoveryOperatorConsole\.tsx['"]\)/);
  assert.match(mainSource, /\blazy\s*\(/);
  assert.match(mainSource, /<Suspense\b/);

  const appSource = readFileSync(join(repoRoot, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(appSource, /DesignDnaAndQualityViews\.tsx/);
  assert.match(appSource, /import\(['"]\.\/components\/r25\/DesignDnaWorkspaceView\.tsx['"]\)/);
  assert.match(appSource, /import\(['"]\.\/components\/r25\/QualityControlPanel\.tsx['"]\)/);
  assert.match(appSource, /import\(['"]\.\/components\/r25\/ExportWorkspaceView\.tsx['"]\)/);
  assert.match(appSource, /import\(['"]\.\/components\/r25\/SettingsDetailView\.tsx['"]\)/);

  const designDnaSource = readFileSync(join(repoRoot, 'src/components/r25/DesignDnaWorkspaceView.tsx'), 'utf8');
  assert.match(designDnaSource, /from\s+['"]\.\.\/\.\.\/hooks\/r27\/useDesignDnaLifecycle\.ts['"]/);
  assert.doesNotMatch(designDnaSource, /from\s+['"]\.\.\/\.\.\/hooks\/useFolioWeaveWorkbench\.ts['"]/);

  const viteConfigSource = readFileSync(join(repoRoot, 'vite.config.ts'), 'utf8');
  assert.match(viteConfigSource, /rollupOptions/);
  assert.match(viteConfigSource, /manualChunks/);
  assert.match(viteConfigSource, /vendor-react/);
  assert.match(viteConfigSource, /vendor-icons/);
});
