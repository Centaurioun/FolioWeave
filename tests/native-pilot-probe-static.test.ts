import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PilotStaticUXPReportSchema } from '../packages/native-bridge/src/pilot-protocol.ts';

const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, 'tools/native-inspector/pilot/manifest.json'), 'utf8')) as Record<string, unknown>;
const source = readFileSync(join(root, 'tools/native-inspector/pilot/main.js'), 'utf8');

function runWithSyntheticUXP(documents: unknown[], host: unknown, versions: unknown) {
  let commands: Record<string, () => void> = {};
  const output: string[] = [];
  let itemCalls = 0;
  const app = { documents: { get length() { return documents.length; }, item(index: number) { itemCalls += 1; return documents[index]; } } };
  const sandbox = {
    require(specifier: string) {
      if (specifier === 'indesign') return { app };
      if (specifier === 'uxp') return { entrypoints: { setup(config: { commands: Record<string, () => void> }) { commands = config.commands; } }, host, versions };
      throw new Error(`Unapproved module: ${specifier}`);
    },
    console: { log(value: string) { output.push(value); } },
  };
  runInNewContext(source, sandbox, { timeout: 1000 });
  commands.reportOpenDocumentIdentity?.();
  return { report: JSON.parse(output[0] ?? 'null') as unknown, itemCalls };
}

test('pilot manifest is an InDesign command plugin with no permissions', () => {
  assert.equal(manifest.manifestVersion, 5);
  assert.deepEqual(manifest.host, { app: 'ID', minVersion: '18.5.0' });
  assert.ok(Array.isArray(manifest.entrypoints));
  assert.equal((manifest.entrypoints as Array<{ type: string }>).length, 1);
  assert.equal((manifest.entrypoints as Array<{ type: string }>)[0]?.type, 'command');
  assert.equal('requiredPermissions' in manifest, false);
  assert.equal('permissions' in manifest, false);
});

test('pilot source is closed and uses only approved UXP and InDesign entrypoints', () => {
  const requires = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(requires, ['indesign', 'uxp']);
  assert.match(source, /host-reported-unbound-untrusted/);
  for (const field of ['id', 'fullName', 'filePath', 'saved', 'modified']) assert.match(source, new RegExp(`\\b${field}\\b`));
  assert.match(source, /documents\.length/);
  assert.match(source, /documents\.item\(/);
  assert.match(source, /count\s*===\s*1/);
  assert.match(source, /documents:\s*\[\]/);
  assert.match(source, /Number\.isSafeInteger\(count\)/);
  assert.match(source, /console\.log\(/);
  assert.doesNotMatch(source, /\b(requestId|sessionId|nonce|probeSha256|capturedAt)\b/);
  assert.doesNotMatch(source, /activeDocument|\.open\s*\(|\.close\s*\(|\.select\s*\(|\.save\s*\(|\.export\s*\(|eval\s*\(|Function\s*\(/i);
  assert.doesNotMatch(source, /fetch\s*\(|XMLHttpRequest|WebSocket|https?:\/\/|localFileSystem|\.fs\b|clipboard|child_process|spawn\s*\(/i);
  assert.doesNotMatch(source, /process\.env|arguments|caller|scriptSource|callerSuppliedPath/i);
});

test('candidate emits the exact bounded one-document unbound report shape under synthetic UXP stubs', () => {
  const path = '/synthetic/derivative.idml';
  const { report, itemCalls } = runWithSyntheticUXP([
    { id: 27, fullName: path, filePath: path, saved: true, modified: false },
  ], { name: 'InDesign', version: '21.0.0' }, { uxp: '8.0.0' });
  assert.deepEqual(report, {
    classification: 'host-reported-unbound-untrusted',
    host: { name: 'InDesign', version: '21.0.0', uxpVersion: '8.0.0' },
    status: 'reported',
    documentCount: 1,
    documents: [{ id: '27', fullName: path, filePath: path, saved: true, modified: false }],
  });
  assert.equal(PilotStaticUXPReportSchema.safeParse(report).success, true);
  assert.equal(itemCalls, 1);
});

test('candidate reports zero/multiple documents without selecting a first or frontmost document', () => {
  const documents = [
    { id: 1, fullName: '/one.idml', filePath: '/one.idml', saved: true, modified: false },
    { id: 2, fullName: '/two.idml', filePath: '/two.idml', saved: true, modified: false },
  ];
  for (const candidates of [[], documents]) {
    const { report, itemCalls } = runWithSyntheticUXP(candidates, { name: null, version: null }, { uxp: null });
    assert.equal(PilotStaticUXPReportSchema.safeParse(report).success, true);
    assert.deepEqual(report, {
      classification: 'host-reported-unbound-untrusted',
      host: { name: null, version: null, uxpVersion: null },
      status: 'blocked-document-count',
      documentCount: candidates.length,
      documents: [],
    });
    assert.equal(itemCalls, 0);
  }
});

test('candidate emits the exact minimal report-size refusal when JSON expansion exceeds its bound', () => {
  const giant = '\u0000'.repeat(1024);
  const { report } = runWithSyntheticUXP([
    { id: giant, fullName: giant, filePath: giant, saved: true, modified: false },
  ], { name: giant, version: giant }, { uxp: giant });
  assert.deepEqual(report, { classification: 'host-reported-unbound-untrusted', status: 'blocked-report-size' });
  assert.equal(PilotStaticUXPReportSchema.safeParse(report).success, true);
});
