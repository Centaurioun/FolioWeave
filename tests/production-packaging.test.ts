import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');

test('server.ts dynamically imports vite only outside production mode', () => {
  const serverSource = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  assert.doesNotMatch(
    serverSource,
    /^\s*import\s+.*from\s+['"]vite['"]/m,
    'server.ts must not statically import vite at top level',
  );
  assert.match(
    serverSource,
    /if\s*\(process\.env\.NODE_ENV\s*!==\s*'production'\)\s*\{[\s\S]*?await\s+import\('vite'\)/,
    'server.ts must dynamically import vite inside the non-production branch',
  );
});

test('package.json sets NODE_ENV=production in start and separates runtime vs build dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  assert.equal(pkg.scripts.start, 'NODE_ENV=production node dist-server/server.js');
  assert.equal(pkg.dependencies.tsx, undefined, 'tsx must not be required in production dependencies');
  assert.ok(pkg.devDependencies.tsx, 'tsx must remain in devDependencies for source-only scripts');

  for (const buildPkg of ['vite', '@vitejs/plugin-react', '@tailwindcss/vite']) {
    assert.equal(pkg.dependencies[buildPkg], undefined, `${buildPkg} must not be in production dependencies`);
    assert.ok(pkg.devDependencies[buildPkg], `${buildPkg} must be in devDependencies`);
  }
});

test('index.html has zero external Google Fonts CDN references', () => {
  const html = readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
});

test('src/main.tsx lazy-loads operator console routes behind Suspense', () => {
  const mainSource = readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
  assert.doesNotMatch(mainSource, /^\s*import\s+.*LocalPairingPage/m);
  assert.doesNotMatch(mainSource, /^\s*import\s+.*NativeDiscoveryOperatorConsole/m);
  assert.match(mainSource, /lazy\(\(\)\s*=>\s*import\('\.\/components\/LocalPairingPage\.tsx'\)/);
  assert.match(mainSource, /lazy\(\(\)\s*=>\s*import\('\.\/components\/NativeDiscoveryOperatorConsole\.tsx'\)/);
  assert.match(mainSource, /<Suspense\b/);
});
