import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT_FILE_TOKEN = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:[cm]?[jt]s|sh|json)$/;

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

function readPackageManifest(): PackageManifest {
  return JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as PackageManifest;
}

function extractScriptFileTargets(command: string): string[] {
  const tokens = command
    .split(/\s+/)
    .map((token) => token.replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);

  return tokens.filter((token) => !token.startsWith('-') && SCRIPT_FILE_TOKEN.test(token));
}

function buildOutputs(scripts: Record<string, string>): Set<string> {
  const outputs = new Set<string>();
  for (const command of [scripts.build, scripts['build:server']]) {
    if (!command) continue;
    for (const match of command.matchAll(/--outfile=([^\s]+)/g)) outputs.add(match[1].replace(/^[\"']|[\"']$/g, ''));
  }
  return outputs;
}

function extractWorkflowVersions(workflowContent: string, key: 'bun-version' | 'node-version'): string[] {
  const pattern = new RegExp(`^\\s*${key}:\\s*['"]?([^'"\\s#]+)['"]?`, 'gm');
  const versions = Array.from(workflowContent.matchAll(pattern), (match) => match[1]);
  assert.ok(versions.length > 0, `Missing ${key} in .github/workflows/ci.yml`);
  return versions;
}

function extractWorkflowVersion(workflowContent: string, key: 'bun-version' | 'node-version'): string {
  const versions = extractWorkflowVersions(workflowContent, key);
  const uniqueVersions = [...new Set(versions)];
  assert.equal(
    uniqueVersions.length,
    1,
    `Inconsistent ${key} pins in .github/workflows/ci.yml: ${uniqueVersions.join(', ')}`,
  );
  return uniqueVersions[0]!;
}

test('every file path referenced in package.json scripts exists and stale/retired scripts remain removed', () => {
  const manifest = readPackageManifest();
  const scripts = manifest.scripts ?? {};

  assert.ok(Object.keys(scripts).length > 0, 'package.json must define scripts');
  assert.equal(scripts['preview'], undefined, 'backend-less preview script must remain removed');
  assert.equal(scripts['native:publish'], undefined, 'retired native:publish script must remain removed');
  assert.equal(scripts['clean'], 'rm -rf dist dist-server');
  assert.equal(scripts.start, 'NODE_ENV=production node dist-server/server.js');
  assert.equal(scripts['mcp:stdio'], 'node dist-server/mcp-stdio.js');
  assert.equal(scripts['backup:local'], 'node dist-server/local-backup.js');
  assert.equal(scripts['authority:provision'], 'node dist-server/provision-execution-authority.js');
  assert.equal(scripts['native:recover'], 'node dist-server/run-coordinated-recovery.js');
  assert.equal(scripts['native:approval-key:init'], 'node dist-server/init-native-approval-key.js');
  assert.ok(scripts['build:server']?.includes('tools/native-inspector/init-native-approval-key.ts'));
  assert.equal(scripts.dev, 'tsx server.ts');
  assert.ok(manifest.devDependencies?.tsx, 'tsx remains available to source-only developer commands');
  assert.equal(manifest.dependencies?.tsx, undefined, 'production operator CLIs use built-in Node entrypoints');

  const generatedTargets = buildOutputs(scripts);
  const checkedTargets: string[] = [];
  for (const [scriptName, command] of Object.entries(scripts)) {
    const targets = extractScriptFileTargets(command);
    for (const target of targets) {
      if (generatedTargets.has(target)) {
        checkedTargets.push(target);
        continue;
      }
      const absolutePath = join(repositoryRoot, target);
      let stat;
      try {
        stat = statSync(absolutePath);
      } catch {
        assert.fail(`Script "${scriptName}" references missing file: ${target}`);
      }
      assert.ok(stat.isFile(), `Script "${scriptName}" target is not a regular file: ${target}`);
      checkedTargets.push(target);
    }
  }

  assert.ok(checkedTargets.includes('dist-server/local-backup.js'));
  assert.ok(checkedTargets.includes('dist-server/provision-execution-authority.js'));
  assert.ok(checkedTargets.includes('dist-server/run-coordinated-recovery.js'));
  assert.ok(checkedTargets.includes('dist-server/init-native-approval-key.js'));
  assert.ok(checkedTargets.includes('scripts/run-unit-tests.ts'));
  assert.ok(checkedTargets.includes('tests/e2e/run.mjs'));
});

test('.node-version, .bun-version, package.json engines/packageManager, and ci.yml stay synchronized', () => {
  const manifest = readPackageManifest();
  const nodeVersion = readFileSync(join(repositoryRoot, '.node-version'), 'utf8').trim();
  const bunVersion = readFileSync(join(repositoryRoot, '.bun-version'), 'utf8').trim();
  const ciWorkflow = readFileSync(join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8');

  assert.match(nodeVersion, /^\d+\.\d+\.\d+$/, '.node-version must be an exact semver string');
  assert.match(bunVersion, /^\d+\.\d+\.\d+$/, '.bun-version must be an exact semver string');

  const ciNodeVersions = extractWorkflowVersions(ciWorkflow, 'node-version');
  const ciBunVersions = extractWorkflowVersions(ciWorkflow, 'bun-version');
  assert.ok(ciNodeVersions.length >= 2, 'ci.yml must pin node-version across all CI jobs');
  assert.ok(ciBunVersions.length >= 2, 'ci.yml must pin bun-version across all CI jobs');

  const ciNodeVersion = extractWorkflowVersion(ciWorkflow, 'node-version');
  const ciBunVersion = extractWorkflowVersion(ciWorkflow, 'bun-version');

  assert.equal(nodeVersion, ciNodeVersion, '.node-version must match ci.yml node-version');
  assert.equal(bunVersion, ciBunVersion, '.bun-version must match ci.yml bun-version');

  const nodeMajor = Number(nodeVersion.split('.')[0]);
  assert.equal(
    manifest.engines?.node,
    `>=${nodeVersion} <${nodeMajor + 1}`,
    'package.json engines.node must match .node-version major-bounded range',
  );
  assert.equal(
    manifest.engines?.bun,
    bunVersion,
    'package.json engines.bun must match .bun-version',
  );
  assert.equal(
    manifest.packageManager,
    `bun@${bunVersion}`,
    'package.json packageManager must match .bun-version',
  );
});

test('script target extractor captures local file targets and ignores flags and binary names', () => {
  assert.deepEqual(extractScriptFileTargets('rm -rf dist'), []);
  assert.deepEqual(extractScriptFileTargets('rm -rf dist server.js'), ['server.js']);
  assert.deepEqual(
    extractScriptFileTargets('node --import tsx tools/native-inspector/provision-execution-authority.ts'),
    ['tools/native-inspector/provision-execution-authority.ts'],
  );
  assert.deepEqual(extractScriptFileTargets('tsc --noEmit'), []);
});

test('extractWorkflowVersion validates all CI jobs and rejects drift in unit-tests', () => {
  const matchingWorkflow = `jobs:
  typecheck-build-e2e:
    steps:
      - with:
          bun-version: '1.4.0'
      - with:
          node-version: '22.23.3'
  unit-tests:
    steps:
      - with:
          bun-version: '1.4.0'
      - with:
          node-version: '22.23.3'
`;
  assert.equal(extractWorkflowVersion(matchingWorkflow, 'bun-version'), '1.4.0');
  assert.equal(extractWorkflowVersion(matchingWorkflow, 'node-version'), '22.23.3');

  const driftedBunWorkflow = matchingWorkflow.replace(
    "  unit-tests:\n    steps:\n      - with:\n          bun-version: '1.4.0'",
    "  unit-tests:\n    steps:\n      - with:\n          bun-version: '1.3.9'",
  );
  assert.throws(
    () => extractWorkflowVersion(driftedBunWorkflow, 'bun-version'),
    /Inconsistent bun-version pins.*1\.4\.0, 1\.3\.9/,
  );

  const driftedNodeWorkflow = matchingWorkflow.replace(
    /unit-tests:[\s\S]*node-version: '22\.23\.3'/,
    (segment) => segment.replace("node-version: '22.23.3'", "node-version: '22.20.0'"),
  );
  assert.throws(
    () => extractWorkflowVersion(driftedNodeWorkflow, 'node-version'),
    /Inconsistent node-version pins.*22\.23\.3, 22\.20\.0/,
  );
});
