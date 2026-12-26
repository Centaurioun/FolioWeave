import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = process.cwd();

interface PackageManifest {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPackageJson(): PackageManifest {
  return JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as PackageManifest;
}

test('package.json runs scripts.start on compiled dist-server bundle with tsx and Vite packages in devDependencies', () => {
  const pkg = readPackageJson();

  assert.equal(pkg.scripts?.start, 'NODE_ENV=production node dist-server/server.js');
  assert.equal(pkg.scripts?.['mcp:stdio'], 'node dist-server/mcp-stdio.js');
  assert.equal(pkg.scripts?.['backup:local'], 'node dist-server/local-backup.js');
  assert.equal(pkg.scripts?.['authority:provision'], 'node dist-server/provision-execution-authority.js');
  assert.equal(pkg.scripts?.['native:recover'], 'node dist-server/run-coordinated-recovery.js');
  assert.equal(pkg.scripts?.['native:approval-key:init'], 'node dist-server/init-native-approval-key.js');
  assert.equal(pkg.scripts?.dev, 'tsx server.ts');

  assert.equal(pkg.dependencies?.tsx, undefined, 'tsx must not be required in production dependencies when using compiled bundles');
  assert.ok(pkg.devDependencies?.tsx, 'tsx must remain in devDependencies for development scripts');

  for (const buildPkg of ['vite', '@vitejs/plugin-react', '@tailwindcss/vite']) {
    assert.equal(
      pkg.dependencies?.[buildPkg],
      undefined,
      `${buildPkg} must not be in production dependencies`,
    );
    assert.ok(
      pkg.devDependencies?.[buildPkg],
      `${buildPkg} must be classified in devDependencies`,
    );
  }
});

test('server.ts avoids top-level static vite imports and loads vite dynamically only outside production', () => {
  const serverSource = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');

  assert.doesNotMatch(
    serverSource,
    /^\s*import\s+[\s\S]*?\s+from\s+['"]vite['"];?/m,
    'server.ts must not statically import vite at top level',
  );

  const nonProdBranchMatch = serverSource.match(
    /if\s*\(\s*process\.env\.NODE_ENV\s*!==\s*['"]production['"]\s*\)\s*\{([\s\S]*?)\}\s*else\s*\{/,
  );
  assert.ok(nonProdBranchMatch, 'server.ts must guard Vite dev middleware with process.env.NODE_ENV !== "production"');
  assert.match(
    nonProdBranchMatch[1],
    /await\s+import\(\s*['"]vite['"]\s*\)/,
    'server.ts must dynamically import vite inside the non-production branch',
  );
});

test('index.html has no external Google Fonts CDN links and src/index.css preserves local system font fallbacks', () => {
  const indexHtml = readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.doesNotMatch(indexHtml, /fonts\.googleapis\.com/i, 'index.html must not reference fonts.googleapis.com');
  assert.doesNotMatch(indexHtml, /fonts\.gstatic\.com/i, 'index.html must not reference fonts.gstatic.com');

  const indexCss = readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8');
  assert.match(indexCss, /--font-display:\s*[^;]*\bGeorgia\b[^;]*\bserif\s*;/);
  assert.match(indexCss, /--font-sans:\s*[^;]*-apple-system,\s*BlinkMacSystemFont\b[^;]*\bsans-serif\s*;/);
  assert.match(indexCss, /--font-mono:\s*[^;]*\bmonospace\s*;/);
});
