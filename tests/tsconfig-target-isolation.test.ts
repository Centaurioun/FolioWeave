import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc');

interface TsConfigJson {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  exclude?: string[];
  files?: string[];
  references?: Array<{ path: string }>;
}

function readTsConfig(filename: string): TsConfigJson {
  return JSON.parse(readFileSync(join(repoRoot, filename), 'utf8')) as TsConfigJson;
}

function runNegativeCompileCheck(baseConfigName: string, sourceCode: string): { status: number | null; output: string } {
  const tempDir = mkdtempSync(join(tmpdir(), 'folioweave-tsconfig-iso-'));
  try {
    const probeFile = join(tempDir, 'dom-leak-probe.ts');
    const probeConfig = join(tempDir, 'tsconfig.probe.json');
    writeFileSync(probeFile, sourceCode, 'utf8');
    writeFileSync(
      probeConfig,
      JSON.stringify(
        {
          extends: join(repoRoot, baseConfigName),
          compilerOptions: {
            typeRoots: [join(repoRoot, 'node_modules', '@types')],
          },
          include: [probeFile],
        },
        null,
        2,
      ),
      'utf8',
    );
    const result = spawnSync(tscBin, ['-p', probeConfig, '--noEmit'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    return {
      status: result.status,
      output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test('split tsconfig hierarchy enforces strict mode and target isolation settings', () => {
  const base = readTsConfig('tsconfig.base.json');
  const packages = readTsConfig('tsconfig.packages.json');
  const server = readTsConfig('tsconfig.server.json');
  const client = readTsConfig('tsconfig.client.json');
  const tests = readTsConfig('tsconfig.tests.json');
  const root = readTsConfig('tsconfig.json');

  assert.equal(base.compilerOptions?.strict, true);
  assert.equal(base.compilerOptions?.useUnknownInCatchVariables, true);
  assert.equal(base.compilerOptions?.noEmit, true);
  assert.equal(base.compilerOptions?.moduleResolution, 'bundler');
  assert.equal(base.compilerOptions?.allowJs, undefined);
  assert.equal(base.compilerOptions?.lib, undefined);
  assert.equal(base.compilerOptions?.types, undefined);
  assert.equal(base.compilerOptions?.paths, undefined);

  assert.equal(packages.extends, './tsconfig.base.json');
  assert.deepEqual(packages.compilerOptions?.lib, ['ES2022']);
  assert.deepEqual(packages.compilerOptions?.types, ['node']);
  assert.equal(packages.compilerOptions?.allowJs, undefined);

  assert.equal(server.extends, './tsconfig.base.json');
  assert.deepEqual(server.compilerOptions?.lib, ['ES2022']);
  assert.deepEqual(server.compilerOptions?.types, ['node']);
  assert.equal(server.compilerOptions?.allowJs, undefined);

  assert.equal(client.extends, './tsconfig.base.json');
  assert.deepEqual(client.compilerOptions?.lib, ['ES2022', 'DOM', 'DOM.Iterable']);
  assert.deepEqual(client.compilerOptions?.types, ['vite/client']);
  assert.equal(client.compilerOptions?.jsx, 'react-jsx');
  assert.deepEqual(client.compilerOptions?.paths, { '@/*': ['./*'] });
  assert.ok(client.exclude?.includes('src/server/**'));
  assert.ok(client.exclude?.includes('packages/ai-provider/**'));

  assert.equal(tests.extends, './tsconfig.base.json');
  assert.deepEqual(tests.compilerOptions?.types, ['node']);

  assert.equal(root.extends, './tsconfig.base.json');
  assert.deepEqual(
    root.references?.map((ref) => ref.path),
    [
      './tsconfig.packages.json',
      './tsconfig.server.json',
      './tsconfig.client.json',
      './tsconfig.tests.json',
    ],
  );
});

test('negative compile: tsconfig.packages.json rejects DOM globals (window, document)', () => {
  const result = runNegativeCompileCheck(
    'tsconfig.packages.json',
    'export const w = window.location.href;\nexport const d = document.title;\n',
  );
  assert.notEqual(result.status, 0, 'Expected tsc to fail when referencing window/document in packages target');
  assert.match(result.output, /error TS2304: Cannot find name 'window'/);
  assert.match(result.output, /error TS(?:2304|2584): Cannot find name 'document'/);
});

test('negative compile: tsconfig.server.json rejects DOM globals (window, document)', () => {
  const result = runNegativeCompileCheck(
    'tsconfig.server.json',
    'export const w = window.location.href;\nexport const d = document.title;\n',
  );
  assert.notEqual(result.status, 0, 'Expected tsc to fail when referencing window/document in server target');
  assert.match(result.output, /error TS2304: Cannot find name 'window'/);
  assert.match(result.output, /error TS(?:2304|2584): Cannot find name 'document'/);
});

test('tsconfig.client.json excludes server modules and packages/ai-provider', () => {
  const showConfig = spawnSync(tscBin, ['-p', join(repoRoot, 'tsconfig.client.json'), '--showConfig'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(showConfig.status, 0, `tsconfig.client.json --showConfig failed: ${showConfig.stderr}`);
  const resolved = JSON.parse(showConfig.stdout) as { files?: string[] };
  const rootFiles = resolved.files ?? [];
  assert.ok(rootFiles.length > 0, 'tsconfig.client.json must include client root files');
  assert.equal(
    rootFiles.some((file) => file.includes('src/server/')),
    false,
    'tsconfig.client.json must exclude src/server/* from its root program files',
  );
  assert.equal(
    rootFiles.some((file) => file.includes('packages/ai-provider/')),
    false,
    'tsconfig.client.json must exclude packages/ai-provider/* from its root program files',
  );

  const result = spawnSync(tscBin, ['-p', join(repoRoot, 'tsconfig.client.json'), '--noEmit'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `tsconfig.client.json failed: ${result.stderr}`);
  const clientImportsAiProvider = rootFiles.some((file) =>
    readFileSync(join(repoRoot, file), 'utf8').includes('packages/ai-provider'),
  );
  assert.equal(
    clientImportsAiProvider,
    false,
    'client root files must not directly import packages/ai-provider/*',
  );
});
