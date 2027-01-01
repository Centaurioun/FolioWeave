import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { PACKAGE_ROOT, resolvePackagePath, resolvePackageRoot } from '../src/server/package-root.ts';
import { verifyDiscoveryCandidateInventory } from '../r01/neon106/native-transport-helpers.ts';
import { attachSpaFrontend } from '../server.ts';
import { LOCAL_API_TOKEN_META_NAME } from '../src/server/local-api-token.ts';

function listenEphemeral(app: express.Express): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolveServer, rejectServer) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null;
      if (!address) {
        server.close(() => rejectServer(new Error('Failed to bind ephemeral port')));
        return;
      }
      resolveServer({
        port: address.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
    server.on('error', rejectServer);
  });
}

test('resolvePackageRoot handles both source module paths and dist-server bundle paths', () => {
  const fakeRepoRoot = path.resolve(os.tmpdir(), 'folioweave-root-sample');
  const sourceModuleUrl = pathToFileURL(path.join(fakeRepoRoot, 'src', 'server', 'package-root.ts'));
  const bundleModuleUrl = pathToFileURL(path.join(fakeRepoRoot, 'dist-server', 'server.js'));

  assert.equal(resolvePackageRoot(sourceModuleUrl), fakeRepoRoot);
  assert.equal(resolvePackageRoot(bundleModuleUrl), fakeRepoRoot);
  assert.equal(resolvePackageRoot(sourceModuleUrl.href), fakeRepoRoot);
  assert.equal(resolvePackageRoot(bundleModuleUrl.href), fakeRepoRoot);

  assert.ok(existsSync(path.join(PACKAGE_ROOT, 'package.json')), 'PACKAGE_ROOT must point to repository root');
  assert.equal(resolvePackagePath('index.html'), path.join(PACKAGE_ROOT, 'index.html'));
});

test('verifyDiscoveryCandidateInventory succeeds when process.cwd() is an external directory', async () => {
  const externalDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-discovery-cwd-')));
  const originalCwd = process.cwd();
  try {
    process.chdir(externalDir);
    const verified = await verifyDiscoveryCandidateInventory();
    assert.equal(verified, true, 'Discovery candidate inventory must resolve via package root, not process.cwd()');
  } finally {
    process.chdir(originalCwd);
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('attachSpaFrontend preserves explicit distPath override and injects local API token', async () => {
  const tempRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-spa-override-')));
  const customDist = path.join(tempRoot, 'custom-dist');
  mkdirSync(customDist, { recursive: true });
  writeFileSync(
    path.join(customDist, 'index.html'),
    '<!doctype html><html><head><title>Override</title></head><body>ok</body></html>',
    'utf8',
  );
  writeFileSync(path.join(customDist, 'app.js'), 'console.log("override");', 'utf8');

  const app = express();
  app.locals.localApiToken = 'a'.repeat(43);
  const spa = await attachSpaFrontend(app, { mode: 'static', distPath: customDist });
  const listener = await listenEphemeral(app);

  try {
    const htmlRes = await fetch(`http://127.0.0.1:${listener.port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('<title>Override</title>'));
    assert.ok(html.includes(`<meta name="${LOCAL_API_TOKEN_META_NAME}" content="${'a'.repeat(43)}" />`));

    const assetRes = await fetch(`http://127.0.0.1:${listener.port}/app.js`);
    assert.equal(assetRes.status, 200);
    assert.equal(await assetRes.text(), 'console.log("override");');
  } finally {
    await listener.close();
    await spa.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('package.json build uses bun run build:server and CI runs bundle smoke tests after build', () => {
  const pkg = JSON.parse(readFileSync(resolvePackagePath('package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.build, 'vite build && bun run build:server');
  assert.equal(pkg.scripts?.['smoke:bundles'], 'tsx scripts/smoke-dist-bundles.ts');

  const ciYaml = readFileSync(resolvePackagePath('.github', 'workflows', 'ci.yml'), 'utf8');
  const buildIdx = ciYaml.indexOf('run: bun run build');
  const smokeIdx = ciYaml.indexOf('run: bun run smoke:bundles');
  const e2eIdx = ciYaml.indexOf('run: bun run e2e');
  assert.ok(buildIdx > 0, 'CI workflow must run bun run build');
  assert.ok(smokeIdx > buildIdx, 'CI workflow must run bun run smoke:bundles after bun run build');
  assert.ok(e2eIdx > smokeIdx, 'CI workflow must run bun run smoke:bundles before bun run e2e');
});
