import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../src/server/native-approval-key.ts';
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
