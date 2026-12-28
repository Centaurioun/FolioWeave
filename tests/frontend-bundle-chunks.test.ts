import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'vite';

const EXPECTED_CHUNK_PREFIXES = [
  'vendor-react-',
  'vendor-icons-',
  'console-local-pairing-',
  'console-native-discovery-',
  'feature-design-dna-',
  'feature-quality-control-',
  'feature-export-',
  'feature-settings-',
  'feature-issue-planner-',
  'feature-composer-',
] as const;

test('vite production build emits separate vendor, operator console, and feature chunks', async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'folioweave-vite-chunks-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  await build({
    configFile: join(process.cwd(), 'vite.config.ts'),
    logLevel: 'silent',
    build: {
      outDir,
      emptyOutDir: true,
    },
  });

  const assetFiles = readdirSync(join(outDir, 'assets')).filter((name) => name.endsWith('.js'));

  for (const prefix of EXPECTED_CHUNK_PREFIXES) {
    assert.ok(
      assetFiles.some((file) => file.startsWith(prefix)),
      `Expected emitted JS chunk starting with "${prefix}", found: ${assetFiles.join(', ')}`
    );
  }

  const indexEntryFile = assetFiles.find((file) => file.startsWith('index-'));
  assert.ok(indexEntryFile, `Expected main entry chunk "index-*.js", found: ${assetFiles.join(', ')}`);

  const entryBundle = readFileSync(join(outDir, 'assets', indexEntryFile), 'utf8');
  assert.ok(
    entryBundle.length < 15_000,
    `Expected tiny lazy-loading entry chunk (< 15 KB), got ${entryBundle.length} bytes`,
  );
  assert.doesNotMatch(
    entryBundle,
    /\bimport\s+[^()]*console-local-pairing-/,
    'Main entry chunk must not statically import console-local-pairing chunk',
  );
  assert.doesNotMatch(
    entryBundle,
    /\bimport\s+[^()]*console-native-discovery-/,
    'Main entry chunk must not statically import console-native-discovery chunk',
  );
  assert.match(
    entryBundle,
    /console-local-pairing-/,
    'Main entry chunk should dynamically reference console-local-pairing chunk',
  );
  assert.match(
    entryBundle,
    /console-native-discovery-/,
    'Main entry chunk should dynamically reference console-native-discovery chunk',
  );
});
