import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectLocalInDesignHost, type LocalHostInventorySource } from '../packages/native-bridge/src/pilot-preflight.ts';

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
