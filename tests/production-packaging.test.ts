import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('package.json compiles server bundles with esbuild and excludes build tools from production dependencies', () => {
  const pkg = JSON.parse(readRepoFile('package.json')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  assert.equal(pkg.scripts.start, 'NODE_ENV=production node dist-server/server.js');
  assert.equal(pkg.scripts['mcp:stdio'], 'node dist-server/mcp-stdio.js');
  assert.equal(pkg.scripts['mcp:stdio:dev'], 'tsx src/server/mcp/stdio.ts');
  assert.match(pkg.scripts.build, /vite build/);
  assert.match(pkg.scripts.build, /esbuild server\.ts .*--packages=external .*--outfile=dist-server\/server\.js/);
  assert.match(pkg.scripts.build, /esbuild src\/server\/mcp\/stdio\.ts .*--packages=external .*--outfile=dist-server\/mcp-stdio\.js/);
  assert.match(pkg.scripts.clean, /dist/);
  assert.match(pkg.scripts.clean, /dist-server/);

  for (const devOnlyPkg of ['tsx', 'vite', '@vitejs/plugin-react', '@tailwindcss/vite', 'esbuild']) {
    assert.equal(pkg.dependencies[devOnlyPkg], undefined, `${devOnlyPkg} must not be in production dependencies`);
    assert.ok(pkg.devDependencies[devOnlyPkg], `${devOnlyPkg} must remain in devDependencies`);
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
