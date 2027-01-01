import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import type { ReferenceCandidateFormat } from '../../../packages/contracts/src/index.ts';
import {
  assessReferenceCandidates,
  type AssessedCandidateBundle,
  type NeighborIssueBaseline,
  type ReferenceCandidateInput,
  type ReferenceSelectorOptions,
} from '../../../packages/design-dna/src/index.ts';
import { inspectIdmlBuffer } from '../../../packages/idml-core/src/index.ts';
import { fingerprint } from '../agent-proposal-store.ts';

const issue = z.number().int().positive().max(999999);
const role = z.enum(['interior', 'cover', 'print', 'unknown']);
export const ReferenceIntake = z.object({
  snapshot: ProposalHash,
  candidates: z.array(z.object({ issue, reference: ProposalHash, role: role.optional() }).strict()).min(1).max(24),
  reservedIssues: z.array(issue).max(24),
}).strict();

type Candidate = z.infer<typeof ReferenceIntake>['candidates'][number] & {
  kind: string;
  sha256: string;
  size: number;
};

function sourceConflict(row: Candidate, copies: Candidate[], reserved: Set<number>) {
  if (copies.some(c => reserved.has(c.issue))) return 'reserved';
  if (copies.some(c => c.issue !== row.issue)) return 'shared-across-issues';
  if (copies.some(c => c.kind !== row.kind)) return 'format-conflict';
  if (copies.some(c => (c.role ?? 'unknown') !== (row.role ?? 'unknown'))) return 'role-conflict';
}

function inspectionState(row: Candidate, variants: number) {
  if (variants > 1) return 'edition-review';
  if (row.role === 'cover' || row.role === 'print') return 'non-interior';
  if (row.kind === 'indd') return 'requires-idml-export';
  if (row.kind !== 'idml') return 'format-conflict';
  return row.size > MAX_IDML_AUTO_INSPECT_BYTES ? 'import-size-limit' : 'inspect-idml';
}

// Roles are declarations, never inferred from names. Leave ambiguous editions
// on hold and keep all copies visible, including reserved evaluation files.
export function reviewReferenceIntake(input: z.infer<typeof ReferenceIntake>, rows: Candidate[]) {
  const reserved = new Set(input.reservedIssues);
  const items = rows.map((row) => {
    const declaredRole = row.role ?? 'unknown';
    const editions = rows.filter(other => other.issue === row.issue && (
      declaredRole === 'unknown' || (other.role ?? 'unknown') === 'unknown' || other.role === declaredRole
    ));
    const variants = new Set(editions.map(other => other.sha256)).size;
    const copies = rows.filter((other) => other.sha256 === row.sha256);
    const state = sourceConflict(row, copies, reserved) ?? inspectionState(row, variants);
    return { ...row, declaredRole, copies: copies.length, variants, state };
  });
  const independent = (state: string) => new Set(items
    .filter(item => item.state === state && item.declaredRole === 'interior')
    .map(item => item.sha256));
  return {
    snapshot: input.snapshot,
    selectionDigest: fingerprint([input, rows]),
    distinctFiles: new Set(rows.map(r => r.sha256)).size,
    distinctIssues: new Set(rows.map(r => r.issue)).size,
    distinctInteriorsForInspection: independent('inspect-idml').size,
    pendingInteriorExports: [...independent('requires-idml-export')].sort(),
    nativeExportAuthorized: false,
    items,
    scope: 'selected-source-bytes',
    approved: false,
    interiorsVerified: false,
    nativeOpened: false,
  };
}

export type CandidateMetadataHook = (candidate: {
  absolutePath: string;
  relativePath: string;
  format: ReferenceCandidateFormat;
  sha256: string;
  fileSizeBytes: number;
}) => Promise<Partial<ReferenceCandidateInput> | null | undefined>;

export interface AssessReferenceFolderOptions extends ReferenceSelectorOptions {
  maxDepth?: number;
  maxFiles?: number;
  inspectIdml?: boolean;
  inspectCandidateHook?: CandidateMetadataHook;
}

const MAX_IDML_AUTO_INSPECT_BYTES = 25 * 1024 * 1024;

function streamSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function detectFormat(fileName: string): ReferenceCandidateFormat | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.indd')) return 'indd';
  if (lower.endsWith('.idml')) return 'idml';
  if (lower.endsWith('.pdf')) return 'pdf';
  return null;
}

async function collectCandidateFiles(
  rootDir: string,
  maxDepth: number,
  maxFiles: number,
): Promise<Array<{ absolutePath: string; relativePath: string; format: ReferenceCandidateFormat }>> {
  const collected: Array<{ absolutePath: string; relativePath: string; format: ReferenceCandidateFormat }> = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || collected.length >= maxFiles) return;
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const absPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(absPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const format = detectFormat(entry.name);
      if (!format) continue;
      const relativePath = path.relative(rootDir, absPath).split(path.sep).join('/');
      collected.push({ absolutePath: absPath, relativePath, format });
    }
  }

  await walk(rootDir, 0);
  return collected;
}

async function buildCandidateInput(
  file: { absolutePath: string; relativePath: string; format: ReferenceCandidateFormat },
  options: AssessReferenceFolderOptions,
): Promise<ReferenceCandidateInput> {
  const stat = await fs.stat(file.absolutePath);
  const sha256 = await streamSha256(file.absolutePath);
  const base: ReferenceCandidateInput = {
    relativePath: file.relativePath,
    displayName: path.basename(file.relativePath),
    format: file.format,
    sha256,
    fileSizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };

  if (file.format === 'idml' && options.inspectIdml !== false && stat.size <= MAX_IDML_AUTO_INSPECT_BYTES) {
    try {
      const bytes = await fs.readFile(file.absolutePath);
      base.idmlReport = await inspectIdmlBuffer(bytes, {
        fileId: `ref-${sha256.slice(0, 12)}`,
        fileName: path.basename(file.relativePath),
        isSampleData: false,
      });
    } catch {
      base.nativeMetadataNote = 'IDML inspection failed; assessed from file-level signals';
    }
  }

  if (options.inspectCandidateHook) {
    const hookData = await options.inspectCandidateHook({
      absolutePath: file.absolutePath,
      relativePath: file.relativePath,
      format: file.format,
      sha256,
      fileSizeBytes: stat.size,
    });
    if (hookData) {
      return { ...base, ...hookData, relativePath: base.relativePath, format: base.format, sha256: base.sha256 };
    }
  }

  return base;
}

export async function assessReferenceFolder(
  folderPath: string,
  options: AssessReferenceFolderOptions = {},
): Promise<AssessedCandidateBundle> {
  const resolvedRoot = path.resolve(folderPath);
  const files = await collectCandidateFiles(
    resolvedRoot,
    options.maxDepth ?? 4,
    options.maxFiles ?? 256,
  );
  const candidates: ReferenceCandidateInput[] = [];
  for (const file of files) {
    candidates.push(await buildCandidateInput(file, options));
  }
  return assessReferenceCandidates(candidates, {
    ...options,
    issueIdentifier: options.issueIdentifier ?? path.basename(resolvedRoot),
  });
}

export { assessReferenceCandidates, type NeighborIssueBaseline };
