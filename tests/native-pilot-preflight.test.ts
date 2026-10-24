import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMacOSHostInventorySource, inspectLocalInDesignHost, type LocalHostInventorySource } from '../packages/native-bridge/src/pilot-preflight.ts';

function source(version?: string, overrides: Partial<LocalHostInventorySource> = {}): LocalHostInventorySource {
  return {
    platform: 'darwin',
    architecture: 'arm64',
    async candidates() { return version ? ['/Applications/Adobe InDesign.app'] : []; },
    async readBundleMetadata() { return version === undefined ? undefined : { version }; },
    ...overrides,
  };
}

test('reports absent app without inferring host runtime', async () => {
  const report = await inspectLocalInDesignHost(source());
  assert.equal(report.installation, 'absent');
  assert.equal(report.runtimeUxpVersion, 'unknown');
  assert.equal(report.runningHost, 'unknown');
  assert.equal(report.hostCompatibility, 'unknown');
});

test('18.5.0 is only documented plugin-minimum compatible', async () => {
  const report = await inspectLocalInDesignHost(source('18.5.0'));
  assert.equal(report.installation, 'installed');
  assert.equal(report.bundleVersion, '18.5.0');
  assert.equal(report.documentedPluginMinimum, 'met');
  assert.equal(report.hostCompatibility, 'unknown');
});

test('reports older bundle as below documented minimum', async () => {
  const report = await inspectLocalInDesignHost(source('18.4.1'));
  assert.equal(report.documentedPluginMinimum, 'not-met');
});

test('malformed metadata does not expose an inferred version', async () => {
  const report = await inspectLocalInDesignHost(source('not-a-version'));
  assert.equal(report.installation, 'unknown');
  assert.equal(report.bundleVersion, undefined);
});

test('inaccessible candidate inventory is unknown, not absent', async () => {
  const report = await inspectLocalInDesignHost(source(undefined, {
    async candidates() { throw new Error('denied'); },
  }));
  assert.equal(report.installation, 'unknown');
});

test('non-macOS platform is unsupported without probing candidates', async () => {
  let probed = false;
  const report = await inspectLocalInDesignHost(source(undefined, {
    platform: 'linux',
    async candidates() { probed = true; return []; },
  }));
  assert.equal(report.installation, 'unsupported-platform');
  assert.equal(report.hostCompatibility, 'unknown');
  assert.equal(probed, false);
});

test('recognizes the normal nested Adobe InDesign app bundle layout and two-part bundle versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'folio-pilot-inventory-'));
  try {
    const app = join(root, 'Adobe InDesign 2025', 'Adobe InDesign 2025.app');
    await mkdir(join(app, 'Contents'), { recursive: true });
    await writeFile(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>20.0</string></dict></plist>');
    const source = createMacOSHostInventorySource({ platform: 'darwin', applicationRoots: [root] });
    const report = await inspectLocalInDesignHost(source);
    assert.equal(report.installation, 'installed');
    assert.equal(report.bundleVersion, '20.0');
    assert.equal(report.documentedPluginMinimum, 'met');
    assert.equal(report.hostCompatibility, 'unknown');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('multiple installed InDesign bundles are ambiguous and do not select the first', async () => {
  const report = await inspectLocalInDesignHost(source('20.0.0', {
    async candidates() { return ['/Applications/Adobe InDesign A.app', '/Applications/Adobe InDesign B.app']; },
  }));
  assert.equal(report.installation, 'unknown');
  assert.equal(report.bundlePath, undefined);
});

test('binary Info.plist version is read through the injected fixed metadata reader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'folio-pilot-binary-plist-'));
  let readPath = '';
  try {
    const app = join(root, 'Adobe InDesign.app');
    await mkdir(join(app, 'Contents'), { recursive: true });
    await writeFile(join(app, 'Contents', 'Info.plist'), Buffer.from('bplist00synthetic'));
    const source = createMacOSHostInventorySource({
      platform: 'darwin',
      applicationRoots: [root],
      readBinaryPlistVersion: async (plistPath) => {
        readPath = plistPath;
        return '21.6.0.57';
      },
    });
    const report = await inspectLocalInDesignHost(source);
    assert.equal(report.bundleVersion, '21.6.0.57');
    assert.equal(report.documentedPluginMinimum, 'met');
    assert.equal(readPath, join(app, 'Contents', 'Info.plist'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
