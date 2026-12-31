import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import type { ReferenceCandidateFormat } from '../../../packages/contracts/src/r14/reference-assessment.ts';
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
export const ReferenceIntake = z.object({
  snapshot: ProposalHash,
  candidates: z.array(z.object({ issue, reference: ProposalHash }).strict()).min(1).max(24),
  reservedIssues: z.array(issue).max(24),
}).strict();

type Candidate = z.infer<typeof ReferenceIntake>['candidates'][number] & {
  kind: string;
  sha256: string;
  size: number;
};

// Count independent sources, not files. A reserved or reused hash cannot be
// evidence for a different issue, even when its filename appears canonical.
export function reviewReferenceIntake(input: z.infer<typeof ReferenceIntake>, rows: Candidate[]) {
  const reserved = new Set(input.reservedIssues);
  const hashes = new Map<string, Set<number>>();
  const issues = new Map<number, Set<string>>();
  for (const row of rows) {
    const uses = hashes.get(row.sha256) ?? new Set<number>();
    uses.add(row.issue);
    hashes.set(row.sha256, uses);
    const variants = issues.get(row.issue) ?? new Set<string>();
    variants.add(row.sha256);
    issues.set(row.issue, variants);
  }
  const items = rows.map((row) => {
    const uses = hashes.get(row.sha256)!;
    const variants = issues.get(row.issue)!.size;
    const copies = rows.filter((other) => other.sha256 === row.sha256);
    const state = [...uses].some((n) => reserved.has(n))
      ? 'reserved'
      : uses.size > 1
        ? 'shared-across-issues'
        : variants > 1
          ? 'edition-review'
          : copies.some((c) => c.kind !== row.kind)
            ? 'format-conflict'
            : row.kind === 'indd'
              ? 'requires-idml-export'
              : row.size > 25 * 1024 * 1024
                ? 'import-size-limit'
                : 'inspect-idml';
    return { ...row, copies: copies.length, variants, state };
  });
  return {
    snapshot: input.snapshot,
    selectionDigest: fingerprint([input, rows]),
    distinctFiles: hashes.size,
    distinctIssues: issues.size,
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
