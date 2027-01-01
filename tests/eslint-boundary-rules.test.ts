import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ESLint } from 'eslint';

const repoRoot = process.cwd();
const eslint = new ESLint({ cwd: repoRoot });

async function lintSynthetic(relativePath: string, code: string) {
  const results = await eslint.lintText(code, {
    filePath: path.join(repoRoot, relativePath),
  });
  assert.equal(results.length, 1);
  return results[0]!.messages;
}

test('ESLint boundary rules reject browser globals in src/server/ and packages/', async () => {
  const serverMessages = await lintSynthetic(
    'src/server/__synthetic-browser-global__.ts',
    'export const href = window.location.href;\n',
  );
  assert.ok(
    serverMessages.some((m) => m.ruleId === 'no-restricted-globals' && m.severity === 2),
    `Expected no-restricted-globals error in src/server/, got: ${JSON.stringify(serverMessages)}`,
  );

  const packageMessages = await lintSynthetic(
    'packages/idml-core/src/__synthetic-browser-global__.ts',
    'export const title = document.title;\nexport const host = window.location.host;\n',
  );
  assert.equal(
    packageMessages.filter((m) => m.ruleId === 'no-restricted-globals' && m.severity === 2).length,
    2,
    `Expected 2 no-restricted-globals errors in packages/, got: ${JSON.stringify(packageMessages)}`,
  );
});

test('ESLint boundary rules reject navigator, localStorage, and HTMLElement in Node/tool modules', async () => {
  const toolMessages = await lintSynthetic(
    'tools/native-inspector/__synthetic-browser-global__.ts',
    [
      'export const ua = navigator.userAgent;',
      'export const token = localStorage.getItem("k");',
      'export const isEl = (v: unknown) => v instanceof HTMLElement;',
    ].join('\n'),
  );
  assert.equal(
    toolMessages.filter((m) => m.ruleId === 'no-restricted-globals' && m.severity === 2).length,
    3,
    `Expected 3 no-restricted-globals errors in tools/, got: ${JSON.stringify(toolMessages)}`,
  );
});

test('ESLint boundary rules reject packages/ai-provider and src/server imports in src/components/', async () => {
  const aiProviderRelative = await lintSynthetic(
    'src/components/__synthetic-ai-import__.tsx',
    "import { createAiProvider } from '../../packages/ai-provider/src/index.ts';\nexport const x = createAiProvider;\n",
  );
  assert.ok(
    aiProviderRelative.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary no-restricted-imports error for relative packages/ai-provider import, got: ${JSON.stringify(aiProviderRelative)}`,
  );

  const aiProviderAlias = await lintSynthetic(
    'src/components/__synthetic-ai-alias__.tsx',
    "import { createAiProvider } from '@/packages/ai-provider/src/index.ts';\nexport const x = createAiProvider;\n",
  );
  assert.ok(
    aiProviderAlias.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary no-restricted-imports error for alias packages/ai-provider import, got: ${JSON.stringify(aiProviderAlias)}`,
  );

  const serverRelative = await lintSynthetic(
    'src/components/__synthetic-server-import__.tsx',
    "import { ProjectRepository } from '../server/repository.ts';\nexport const x = ProjectRepository;\n",
  );
  assert.ok(
    serverRelative.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary no-restricted-imports error for relative src/server import, got: ${JSON.stringify(serverRelative)}`,
  );

  const serverAlias = await lintSynthetic(
    'src/components/__synthetic-server-alias__.tsx',
    "import { ProjectRepository } from '@/src/server/repository.ts';\nexport const x = ProjectRepository;\n",
  );
  assert.ok(
    serverAlias.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary no-restricted-imports error for alias src/server import, got: ${JSON.stringify(serverAlias)}`,
  );
});

test('ESLint boundary rules allow valid browser globals, type-only server imports in src/components/, and server-side ai-provider imports in src/server/', async () => {
  const clientMessages = await lintSynthetic(
    'src/components/__synthetic-valid-client__.tsx',
    "import type { ProjectRepository } from '../server/repository.ts';\nexport type RepoType = ProjectRepository;\nexport function ReadHref() { return <span>{window.location.href}{document.title}</span>; }\n",
  );
  assert.deepEqual(clientMessages, []);

  const serverMessages = await lintSynthetic(
    'src/server/__synthetic-valid-server__.ts',
    "import '../../packages/ai-provider/src/index.ts';\nexport const ok = true;\n",
  );
  assert.deepEqual(serverMessages, []);
});

test('ESLint boundary rules reject browser globals in r01/ server modules and tools/*.mjs CLI scripts', async () => {
  const r01Messages = await lintSynthetic(
    'r01/__synthetic-browser-global__.ts',
    'export const href = window.location.href;\nexport const title = document.title;\n',
  );
  assert.equal(
    r01Messages.filter((m) => m.ruleId === 'no-restricted-globals' && m.severity === 2).length,
    2,
    `Expected 2 no-restricted-globals errors in r01/, got: ${JSON.stringify(r01Messages)}`,
  );

  const toolMjsMessages = await lintSynthetic(
    'tools/__synthetic-cli__.mjs',
    'export const href = window.location.href;\nexport const token = localStorage.getItem("k");\n',
  );
  assert.equal(
    toolMjsMessages.filter((m) => m.ruleId === 'no-restricted-globals' && m.severity === 2).length,
    2,
    `Expected 2 no-restricted-globals errors in tools/*.mjs, got: ${JSON.stringify(toolMjsMessages)}`,
  );
});

test('ESLint boundary rules reject dynamic server/ai-provider imports and node:* imports in browser src/', async () => {
  const dynamicServer = await lintSynthetic(
    'src/components/__synthetic-dynamic-server__.tsx',
    "export const loadRepo = () => import('../server/repository.ts');\n",
  );
  assert.ok(
    dynamicServer.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary error for dynamic src/server import, got: ${JSON.stringify(dynamicServer)}`,
  );

  const dynamicAi = await lintSynthetic(
    'src/components/__synthetic-dynamic-ai__.tsx',
    "export const loadAi = () => import('../../packages/ai-provider/src/index.ts');\n",
  );
  assert.ok(
    dynamicAi.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary error for dynamic packages/ai-provider import, got: ${JSON.stringify(dynamicAi)}`,
  );

  const staticNode = await lintSynthetic(
    'src/lib/__synthetic-node-static__.ts',
    "import { readFileSync } from 'node:fs';\nexport const fn = readFileSync;\n",
  );
  assert.ok(
    staticNode.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary error for static node:* import, got: ${JSON.stringify(staticNode)}`,
  );

  const dynamicNode = await lintSynthetic(
    'src/lib/__synthetic-node-dynamic__.ts',
    "export const loadPath = () => import('node:path');\n",
  );
  assert.ok(
    dynamicNode.some((m) => m.ruleId === 'folioweave-boundary/no-restricted-imports' && m.severity === 2),
    `Expected boundary error for dynamic node:* import, got: ${JSON.stringify(dynamicNode)}`,
  );
});

test('ESLint boundary rules allow lazy client imports, isomorphic allowlist, and type-only node:* imports in src/', async () => {
  const lazyComponent = await lintSynthetic(
    'src/components/__synthetic-lazy-ui__.tsx',
    "export const loadView = () => import('./IdmlInspectorView.tsx');\n",
  );
  assert.deepEqual(lazyComponent, []);

  const isomorphicImport = await lintSynthetic(
    'src/components/__synthetic-isomorphic__.tsx',
    "import { evaluateProofReview } from '../server/production/proof-review.ts';\nexport const fn = evaluateProofReview;\n",
  );
  assert.deepEqual(isomorphicImport, []);

  const typeOnlyNode = await lintSynthetic(
    'src/lib/__synthetic-node-type__.ts',
    "import type { Stats } from 'node:fs';\nexport type FileStats = Stats;\n",
  );
  assert.deepEqual(typeOnlyNode, []);
});
