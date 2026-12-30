import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const COVERED_AUXILIARY_MODULES = [
  'src/server/native-discovery-session.ts',
  'src/server/native-derivative-materializer.ts',
  'src/server/execution-input-materializer.ts',
] as const;

const FORBIDDEN_RAW_MUTATION_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: 'writeFile/writeFileSync', regex: /\bwriteFile(?:Sync)?\b/ },
  { label: 'appendFile/appendFileSync', regex: /\bappendFile(?:Sync)?\b/ },
  { label: 'rename/renameSync', regex: /\brename(?:Sync)?\b/ },
  { label: 'link/linkSync', regex: /\blink(?:Sync)?\b/ },
  { label: 'unlink/unlinkSync', regex: /\bunlink(?:Sync)?\b/ },
  { label: 'mkdir/mkdirSync', regex: /\bmkdir(?:Sync)?\b/ },
  { label: 'O_WRONLY', regex: /\bO_WRONLY\b/ },
  { label: 'O_CREAT', regex: /\bO_CREAT\b/ },
  { label: 'O_RDWR', regex: /\bO_RDWR\b/ },
  { label: 'O_APPEND', regex: /\bO_APPEND\b/ },
];

function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '""');
}

test('covered auxiliary modules delegate all disk mutations to FencedAuxiliaryFs with zero raw fs writes', async () => {
  for (const relPath of COVERED_AUXILIARY_MODULES) {
    const raw = await readFile(path.join(REPO_ROOT, relPath), 'utf8');
    assert.match(
      raw,
      /from\s+['"]\.\/fenced-auxiliary-fs\.ts['"]/,
      `${relPath} must import FencedAuxiliaryFs from ./fenced-auxiliary-fs.ts`,
    );
    const code = stripCommentsAndStrings(raw);
    assert.match(
      code,
      /\bauxiliaryFs\b/,
      `${relPath} must accept and delegate to auxiliaryFs`,
    );

    for (const { label, regex } of FORBIDDEN_RAW_MUTATION_PATTERNS) {
      assert.equal(
        regex.test(code),
        false,
        `${relPath} must not contain raw unfenced filesystem mutation token "${label}"`,
      );
    }
  }
});

test('server.ts binds a single FencedAuxiliaryFs to all three auxiliary components and local-api-token lifecycle', async () => {
  const raw = await readFile(path.join(REPO_ROOT, 'server.ts'), 'utf8');
  assert.match(raw, /from\s+['"]\.\/src\/server\/fenced-auxiliary-fs\.ts['"]/);
  const code = stripCommentsAndStrings(raw);

  assert.match(code, /createFencedAuxiliaryFs\(/);
  assert.match(code, /createReadOnlyAuxiliaryFs\(/);
  assert.match(code, /assertAuxiliaryFsFenceBinding\(/);
  assert.match(code, /new NativeDerivativeMaterializer\([^)]*\{\s*auxiliaryFs\s*\}/);
  assert.match(code, /new NativeDiscoverySessionStore\([^;]*\bauxiliaryFs\b/s);
  assert.match(code, /const routeContext:\s*ServerRouteContext\s*=\s*\{[^;]*\bauxiliaryFs\b/s);
  assert.match(code, /createOwnedTokenFileController\(\s*auxiliaryFs\b/);
  assert.match(code, /closeServerAndDrainWriter\([^)]*beforeLeaseRelease:/);

  // local-api-token must never be written or unlinked with raw fs APIs in server.ts
  assert.equal(/\bwriteFile(?:Sync)?\b/.test(code), false, 'server.ts must not call raw writeFile/writeFileSync');
  assert.equal(/\bunlink(?:Sync)?\b/.test(code), false, 'server.ts must not call raw unlink/unlinkSync');

  const execRoutesRaw = await readFile(path.join(REPO_ROOT, 'r01/neon106/execution-authority-execute.ts'), 'utf8');
  const execRoutesCode = stripCommentsAndStrings(execRoutesRaw);
  assert.match(execRoutesCode, /materializeExecutionInput\([^)]*,\s*\{\s*auxiliaryFs\s*\}\s*\)/);
});
