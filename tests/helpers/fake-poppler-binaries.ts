import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The kernel splits shebangs at spaces. Let sh launch the exact Node runtime,
// then Node treats the shell trampoline as a JavaScript comment.
const quotedNode = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
export const nodeFixtureHeader = `#!/bin/sh\n':' //; exec ${quotedNode} "$0" "$@"`;

export interface FakePopplerBinariesOptions {
  binDir: string;
  pagesJsonPath: string;
  pagesText: readonly string[];
}

export async function createFakePopplerBinaries(
  options: FakePopplerBinariesOptions,
): Promise<{ pdfInfoPath: string; pdfToTextPath: string }> {
  await mkdir(options.binDir, { recursive: true, mode: 0o700 });
  await writeFile(options.pagesJsonPath, JSON.stringify(options.pagesText), 'utf8');

  const pdfInfoPath = path.join(options.binDir, 'pdfinfo');
  const pdfToTextPath = path.join(options.binDir, 'pdftotext');

  await writeFile(
    pdfInfoPath,
    `#!/bin/sh\necho "Pages:          ${options.pagesText.length}"\nexit 0\n`,
    'utf8',
  );
  await writeFile(pdfToTextPath, buildFakePdfToTextScript(options.pagesJsonPath), 'utf8');
  await chmod(pdfInfoPath, 0o755);
  await chmod(pdfToTextPath, 0o755);

  return { pdfInfoPath, pdfToTextPath };
}

function buildFakePdfToTextScript(pagesJsonPath: string): string {
  return [
    nodeFixtureHeader,
    `const fs = require('node:fs');`,
    `const pages = JSON.parse(fs.readFileSync(${JSON.stringify(pagesJsonPath)}, 'utf8'));`,
    `const fIdx = process.argv.indexOf('-f');`,
    `const lIdx = process.argv.indexOf('-l');`,
    `if (fIdx >= 0 && lIdx >= 0) {`,
    `  const first = Number.parseInt(process.argv[fIdx + 1], 10);`,
    `  const last = Number.parseInt(process.argv[lIdx + 1], 10);`,
    `  process.stdout.write(pages.slice(first - 1, last).join('\\f') + '\\f');`,
    `} else {`,
    `  process.stdout.write(pages.join('\\f') + '\\f');`,
    `}`,
  ].join('\n');
}
