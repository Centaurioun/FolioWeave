import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { isDirectEntrypoint } from '../src/server/direct-entrypoint.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';
import { runCoordinatedRecovery } from '../tools/native-inspector/run-coordinated-recovery.ts';

test('direct-entry identity canonicalizes aliases while imported modules remain inert', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-direct-entry-'));
  try {
    const entry = path.join(root, 'entry.mjs');
    const alias = path.join(root, 'entry-link.mjs');
    const other = path.join(root, 'other.mjs');
    writeFileSync(entry, '');
    writeFileSync(other, '');
    symlinkSync(entry, alias);
    const moduleUrl = pathToFileURL(entry).href;

    assert.equal(isDirectEntrypoint(entry, moduleUrl), true);
    assert.equal(isDirectEntrypoint(path.basename(entry), moduleUrl, root), true);
    assert.equal(isDirectEntrypoint(alias, moduleUrl), true);
    assert.equal(isDirectEntrypoint(other, moduleUrl), false);
    assert.equal(isDirectEntrypoint(path.join(root, 'missing.mjs'), moduleUrl), false);
    assert.equal(isDirectEntrypoint(undefined, moduleUrl), false);
    assert.throws(() => provisionExecutionAuthority([]), /Usage:/);
    await assert.rejects(() => runCoordinatedRecovery([]), /Explicit native reconciliation confirmation/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('compiled provision and recovery CLIs retain direct-entry guards through temp aliases and symlinks', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-compiled-entry-'));
  try {
    symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
    const provision = path.join(root, 'provision.js');
    const recovery = path.join(root, 'recovery.js');
    await build({
      entryPoints: {
        provision: path.resolve('tools/native-inspector/provision-execution-authority.ts'),
        recovery: path.resolve('tools/native-inspector/run-coordinated-recovery.ts'),
      },
      outdir: root,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      entryNames: '[name]'
    });

    const checkProvision = (script: string, args: string[]) => {
      const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Usage: --data-root/);
      assert.equal(result.stdout, '');
    };
    checkProvision(provision, ['--non-operative-probe']);
    checkProvision(path.basename(provision), ['--non-operative-probe']);
    const provisionLink = path.join(root, 'provision-link.js');
    symlinkSync(provision, provisionLink);
    checkProvision(provisionLink, ['--non-operative-probe']);

    const recoveryLink = path.join(root, 'recovery-link.js');
    symlinkSync(recovery, recoveryLink);
    const recoveryProbe = spawnSync(process.execPath, [recoveryLink], { cwd: root, encoding: 'utf8' });
    assert.equal(recoveryProbe.status, 1);
    assert.equal(
      recoveryProbe.stderr.split('Coordinated recovery refused or remains uncertain.').length - 1,
      1,
      'the bundled recovery entrypoint must execute its CLI guard once and not launch the imported coordinator CLI',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
