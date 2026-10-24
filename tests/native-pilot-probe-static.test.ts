import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, 'tools/native-inspector/pilot/manifest.json'), 'utf8')) as Record<string, unknown>;
const source = readFileSync(join(root, 'tools/native-inspector/pilot/main.js'), 'utf8');

test('pilot manifest is an InDesign command plugin with no permissions', () => {
  assert.equal(manifest.manifestVersion, 5);
  assert.deepEqual(manifest.host, [{ app: 'ID', minVersion: '18.5.0' }]);
  assert.ok(Array.isArray(manifest.entrypoints));
  assert.equal((manifest.entrypoints as Array<{ type: string }>).length, 1);
  assert.equal((manifest.entrypoints as Array<{ type: string }>)[0]?.type, 'command');
  assert.equal('requiredPermissions' in manifest, false);
  assert.equal('permissions' in manifest, false);
});

test('pilot source is closed and uses only approved UXP and InDesign entrypoints', () => {
  const requires = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(requires, ['indesign', 'uxp']);
  assert.match(source, /host-reported-untrusted/);
  for (const field of ['id', 'fullName', 'filePath', 'saved', 'modified']) assert.match(source, new RegExp(`\\b${field}\\b`));
  assert.match(source, /documents\.length/);
  assert.match(source, /documents\.item\(/);
  assert.match(source, /count\s*===\s*1/);
  assert.match(source, /console\.log\(/);
  assert.doesNotMatch(source, /activeDocument|\.open\s*\(|\.close\s*\(|\.select\s*\(|\.save\s*\(|\.export\s*\(|eval\s*\(|Function\s*\(/i);
  assert.doesNotMatch(source, /fetch\s*\(|XMLHttpRequest|WebSocket|https?:\/\/|localFileSystem|\.fs\b|clipboard|child_process|spawn\s*\(/i);
  assert.doesNotMatch(source, /process\.env|arguments|caller|scriptSource|callerSuppliedPath/i);
});
