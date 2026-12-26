import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const repositoryRoot = process.cwd();

interface PackageManifest {
  packageManager?: string;
  engines?: {
    node?: string;
    bun?: string;
  };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface BunLockfile {
  lockfileVersion?: number;
  workspaces?: Record<string, {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>;
  packages?: Record<string, [string, ...unknown[]]>;
}

function parseJsonc(raw: string): unknown {
  let result = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }

    if (ch === ',') {
      let nextIndex = i + 1;
      while (nextIndex < raw.length && /\s/.test(raw[nextIndex])) {
        nextIndex += 1;
      }
      if (raw[nextIndex] === '}' || raw[nextIndex] === ']') {
        continue;
      }
    }

    result += ch;
  }

  return JSON.parse(result);
}

function readPackageManifest(): PackageManifest {
  return JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as PackageManifest;
}

function readBunLockfile(): BunLockfile {
  return parseJsonc(readFileSync(join(repositoryRoot, 'bun.lock'), 'utf8')) as BunLockfile;
}

function extractScriptFileTargets(command: string): string[] {
  const tokens = command.trim().split(/\s+/);
  return tokens.filter((token) => !token.startsWith('-') && /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(token));
}

test('package.json scripts target existing files, omit retired/misleading scripts, and expose active operator CLIs', () => {
  const manifest = readPackageManifest();
  const scripts = manifest.scripts ?? {};

  assert.equal(scripts.preview, undefined, 'misleading backend-less preview script must be omitted');
  assert.equal(scripts['native:publish'], undefined, 'retired native:publish script must be omitted');
  assert.equal(scripts.clean, 'rm -rf dist dist-server');
  assert.equal(scripts['backup:local'], 'node dist-server/local-backup.js');
  assert.equal(
    scripts['authority:provision'],
    'node dist-server/provision-execution-authority.js',
  );
  assert.equal(scripts['native:recover'], 'node dist-server/run-coordinated-recovery.js');
  assert.equal(scripts['native:approval-key:init'], 'node dist-server/init-native-approval-key.js');

  const buildOutputs = new Set<string>();
  for (const buildScript of [scripts.build, scripts['build:server']]) {
    if (!buildScript) continue;
    for (const match of buildScript.matchAll(/--outfile=([^\s]+)/g)) {
      buildOutputs.add(match[1].replace(/^['"]|['"]$/g, ''));
    }
  }

  for (const [name, command] of Object.entries(scripts)) {
    const targets = extractScriptFileTargets(command);
    for (const target of targets) {
      if (target.startsWith('dist-server/')) {
        assert.ok(
          buildOutputs.has(target),
          `package.json script "${name}" targets compiled output not produced by build: "${target}"`,
        );
        continue;
      }
      assert.ok(
        existsSync(join(repositoryRoot, target)),
        `package.json script "${name}" targets missing file "${target}"`,
      );
    }
  }

  assert.ok(
    existsSync(join(repositoryRoot, 'tools/native-inspector/run-native-publishing-engine.ts')),
    'retired native publishing CLI guard file must remain on disk',
  );
});

test('runtime pins in package.json engines match .node-version, .bun-version, and .github/workflows/ci.yml', () => {
  const manifest = readPackageManifest();
  const nodeVersion = readFileSync(join(repositoryRoot, '.node-version'), 'utf8').trim();
  const bunVersion = readFileSync(join(repositoryRoot, '.bun-version'), 'utf8').trim();
  const ciWorkflow = readFileSync(join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8');

  const ciBunMatch = ciWorkflow.match(/bun-version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+)['"]?/);
  const ciNodeMatch = ciWorkflow.match(/node-version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+)['"]?/);

  assert.ok(ciBunMatch, 'CI workflow must declare bun-version');
  assert.ok(ciNodeMatch, 'CI workflow must declare node-version');

  const ciBunVersion = ciBunMatch[1];
  const ciNodeVersion = ciNodeMatch[1];
  const nodeMajor = Number(ciNodeVersion.split('.')[0]);

  assert.equal(bunVersion, ciBunVersion, '.bun-version must match CI bun-version');
  assert.equal(nodeVersion, ciNodeVersion, '.node-version must match CI node-version');
  assert.equal(manifest.packageManager, `bun@${ciBunVersion}`, 'packageManager must match pinned Bun version');
  assert.equal(manifest.engines?.bun, ciBunVersion, 'engines.bun must match pinned Bun version');
  assert.equal(
    manifest.engines?.node,
    `>=${ciNodeVersion} <${nodeMajor + 1}`,
    'engines.node must pin the CI Node minor/patch lower bound within the same major version',
  );
});

test('package.json and bun.lock omit unused motion/autoprefixer, keep lockfileVersion 2, and unify esbuild on a single tree', () => {
  const manifest = readPackageManifest();
  const lockfile = readBunLockfile();

  assert.equal(manifest.dependencies?.motion, undefined, 'unused motion dependency must be removed');
  assert.equal(manifest.devDependencies?.autoprefixer, undefined, 'unused autoprefixer devDependency must be removed');
  assert.equal(manifest.devDependencies?.esbuild, '^0.28.0', 'esbuild devDependency must align with ^0.28.0');

  assert.equal(lockfile.lockfileVersion, 2, 'bun.lock must preserve lockfileVersion: 2');

  const rootWorkspace = lockfile.workspaces?.[''];
  assert.ok(rootWorkspace, 'bun.lock must contain root workspace entry');
  assert.deepEqual(
    rootWorkspace.dependencies ?? {},
    manifest.dependencies ?? {},
    'bun.lock root workspace dependencies must stay synchronized with package.json',
  );
  assert.deepEqual(
    rootWorkspace.devDependencies ?? {},
    manifest.devDependencies ?? {},
    'bun.lock root workspace devDependencies must stay synchronized with package.json',
  );
  assert.equal(rootWorkspace.dependencies?.motion, undefined, 'bun.lock workspace must not list motion');
  assert.equal(rootWorkspace.devDependencies?.autoprefixer, undefined, 'bun.lock workspace must not list autoprefixer');
  assert.equal(rootWorkspace.devDependencies?.esbuild, '^0.28.0', 'bun.lock workspace must list esbuild ^0.28.0');

  const packages = lockfile.packages ?? {};
  const packageKeys = Object.keys(packages);

  for (const forbidden of ['motion', 'motion-dom', 'motion-utils', 'framer-motion', 'autoprefixer']) {
    assert.ok(
      !packageKeys.some((key) => key === forbidden || key.endsWith(`/${forbidden}`)),
      `bun.lock must not contain unused package "${forbidden}"`,
    );
  }

  const esbuildVersions = new Set<string>();
  const esbuildEntries: string[] = [];

  for (const [key, entry] of Object.entries(packages)) {
    const spec = entry[0];
    if (typeof spec !== 'string') continue;
    const match = spec.match(/^(?:@esbuild\/[^@]+|esbuild)@(.+)$/);
    if (match) {
      esbuildEntries.push(`${key} -> ${spec}`);
      esbuildVersions.add(match[1]);
    }
  }

  assert.ok(esbuildEntries.length > 0, 'bun.lock must retain esbuild entries');
  assert.equal(
    esbuildVersions.size,
    1,
    `bun.lock must resolve a single esbuild version tree, found: ${[...esbuildVersions].join(', ')}`,
  );
  const [resolvedEsbuildVersion] = [...esbuildVersions];
  assert.ok(
    resolvedEsbuildVersion.startsWith('0.28.'),
    `expected unified esbuild 0.28.x tree, found ${resolvedEsbuildVersion}`,
  );
});
