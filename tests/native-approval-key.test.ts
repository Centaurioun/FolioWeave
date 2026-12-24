import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeNativeApprovalKey, isTrustedApprovalPathOwner, loadNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { listenLocalOnly } from '../server.ts';
import express from 'express';

test('approval key initialization is private, no-overwrite, and loadable without revealing the key', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-native-key-'));
  try {
    const keyPath = await initializeNativeApprovalKey(root);
    const info = await stat(keyPath);
    assert.equal(info.mode & 0o777, 0o600);
    const bytes = await readFile(keyPath);
    assert.equal(bytes.toString('utf8').trim().length, 44);
    assert.ok(await loadNativeApprovalKey({ dataRoot: root }));
    await assert.rejects(() => initializeNativeApprovalKey(root), /APPROVAL_HMAC_KEY_ALREADY_EXISTS/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('synthetic ownership policy accepts trusted system ancestors and rejects foreign owners', () => {
  // This is a pure policy seam; it does not claim that the host filesystem was changed or exercised with another UID.
  assert.equal(isTrustedApprovalPathOwner(0, 501, 'ancestor-directory'), true);
  assert.equal(isTrustedApprovalPathOwner(501, 501, 'ancestor-directory'), true);
  assert.equal(isTrustedApprovalPathOwner(502, 501, 'ancestor-directory'), false);
  assert.equal(isTrustedApprovalPathOwner(501, undefined, 'ancestor-directory'), false);
  assert.equal(isTrustedApprovalPathOwner(501, 501, 'private-directory'), true);
  assert.equal(isTrustedApprovalPathOwner(0, 501, 'private-directory'), false);
  assert.equal(isTrustedApprovalPathOwner(502, 501, 'key-file'), false);
  assert.equal(isTrustedApprovalPathOwner(0, 0, 'key-file'), true);
});

test('approval key loader rejects a symlink and an oversized key file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-native-key-unsafe-'));
  try {
    const secretPath = path.join(root, 'secret');
    await writeFile(secretPath, 'z'.repeat(64), { mode: 0o600 });
    const linkPath = path.join(root, 'native-approval-hmac.key');
    await symlink(secretPath, linkPath);
    await assert.rejects(() => loadNativeApprovalKey({ dataRoot: root }), /APPROVAL_HMAC_KEY_FILE_NOT_PRIVATE_REGULAR/);
    await rm(linkPath);
    await writeFile(linkPath, 'z'.repeat(2048), { mode: 0o600 });
    await assert.rejects(() => loadNativeApprovalKey({ dataRoot: root }), /APPROVAL_HMAC_KEY_FILE_CHANGED_OR_UNSAFE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approval key initialization rejects a writable ancestor and a non-private leaf directory', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'fw-native-key-chain-'));
  const root = path.join(parent, 'private');
  try {
    await mkdir(root, { mode: 0o700 });
    await chmod(parent, 0o777);
    await assert.rejects(() => initializeNativeApprovalKey(root), /APPROVAL_HMAC_KEY_DIRECTORY_CHAIN_UNTRUSTED/);
    const absentRoot = path.join(parent, 'not-created', 'private');
    await assert.rejects(() => initializeNativeApprovalKey(absentRoot), /APPROVAL_HMAC_KEY_DIRECTORY_CHAIN_UNTRUSTED/);
    await assert.rejects(() => stat(path.dirname(absentRoot)), { code: 'ENOENT' });
    await chmod(parent, 0o700);
    await chmod(root, 0o755);
    await assert.rejects(() => initializeNativeApprovalKey(root), /APPROVAL_HMAC_KEY_ROOT_NOT_PRIVATE_DIRECTORY/);
  } finally {
    await chmod(parent, 0o700);
    await rm(parent, { recursive: true, force: true });
  }
});

test('approval key initialization refuses an existing trust configuration before creating directories', async () => {
  const root = path.join(os.tmpdir(), `fw-native-key-config-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const priorKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  try {
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'synthetic-existing-key-with-at-least-32-bytes';
    await assert.rejects(
      () => initializeNativeApprovalKey(root),
      /APPROVAL_HMAC_KEY_INITIALIZATION_CONFLICTS_WITH_CONFIGURED_TRUST_ROOT/,
    );
    await assert.rejects(() => stat(root), { code: 'ENOENT' });
    delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = path.join(os.tmpdir(), 'preconfigured.key');
    await assert.rejects(
      () => initializeNativeApprovalKey(root),
      /APPROVAL_HMAC_KEY_INITIALIZATION_CONFLICTS_WITH_CONFIGURED_TRUST_ROOT/,
    );
    await assert.rejects(() => stat(root), { code: 'ENOENT' });
  } finally {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
    if (priorKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = priorKeyFile;
  }
});

test('approval key loader rejects conflicting environment and file credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-native-key-conflict-'));
  try {
    const keyPath = await initializeNativeApprovalKey(root);
    await assert.rejects(() => loadNativeApprovalKey({ envKey: 'x'.repeat(44), keyFile: keyPath }), /APPROVAL_HMAC_KEY_CONFIGURATION_CONFLICT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the production listener helper binds an actual socket only to IPv4 loopback', async () => {
  const app = express();
  const server = listenLocalOnly(app, 0);
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    assert.equal(address.address, '127.0.0.1');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
