import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { z } from 'zod';
import { ProposalHash } from '../../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint, loadProposal, lookupRequestKey } from '../../agent-proposal-store.ts';
import { IssueError } from '../issue.ts';

export const RECIPE_MAX_BYTES = 128 * 1024;
export const PROPOSAL_RUN_STEPS = ['create_issue', 'bind_stories', 'plan_images', 'compose_idml'] as const;
export const NATIVE_RUN_STEPS = [
  'native_compose',
  'native_reflow',
  'native_image_qc',
  'native_toc_convergence',
  'native_proof_render',
  'three_way_revision',
] as const;
export const RUN_STEPS = [...PROPOSAL_RUN_STEPS, ...NATIVE_RUN_STEPS] as const;

export type ProposalRunStep = (typeof PROPOSAL_RUN_STEPS)[number];
export type NativeRunStep = (typeof NATIVE_RUN_STEPS)[number];
export type RunStep = (typeof RUN_STEPS)[number];
export type PastStepReceipt = Awaited<ReturnType<typeof lookupRequestKey>>['receipt'];

export function isProposalRunStep(step: string): step is ProposalRunStep {
  return (PROPOSAL_RUN_STEPS as readonly string[]).includes(step);
}

export function isNativeRunStep(step: string): step is NativeRunStep {
  return (NATIVE_RUN_STEPS as readonly string[]).includes(step);
}

export interface RunSelectionData {
  projectId: string;
  runRef: string;
}

function isOwnedPrivateDir(stat: Stats): boolean {
  if (!stat.isDirectory()) return false;
  if (stat.uid !== process.getuid?.()) return false;
  return (stat.mode & 0o077) === 0;
}

function isSafeRecipeFile(stat: Stats, maxBytes = RECIPE_MAX_BYTES): boolean {
  if (!stat.isFile() || stat.nlink !== 1) return false;
  if (stat.uid !== process.getuid?.()) return false;
  if (stat.size > maxBytes) return false;
  return (stat.mode & 0o077) === 0;
}

export async function recipeDirectory(root: string): Promise<string> {
  const folder = path.join(await realpath(root), 'production-recipes-v1');
  await mkdir(folder, { mode: 0o700 }).catch((e) => {
    if (e.code !== 'EEXIST') throw e;
  });
  const stat = await lstat(folder);
  const resolved = await realpath(folder);
  if (!isOwnedPrivateDir(stat) || resolved !== folder) {
    throw new IssueError('RECIPE_DIRECTORY_UNSAFE');
  }
  return folder;
}

export async function readExactFileBytes(fd: Awaited<ReturnType<typeof open>>, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < bytes.length) {
    const result = await fd.read(bytes, offset, bytes.length - offset, offset);
    if (!result.bytesRead) throw new IssueError('RECIPE_CHANGED');
    offset += result.bytesRead;
  }
  return bytes;
}

export async function readValidatedPrivateJsonFile<T>(
  file: string,
  schema: z.ZodType<T>,
  maxBytes = RECIPE_MAX_BYTES,
): Promise<T> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!isSafeRecipeFile(stat, maxBytes)) throw new IssueError('RECIPE_UNSAFE');
    const bytes = await readExactFileBytes(fd, stat.size);
    return schema.parse(JSON.parse(bytes.toString('utf8')));
  } finally {
    await fd.close();
  }
}

export async function readSavedRecipeFile<TRecipe extends { source: { projectId: string } }>(
  root: string,
  selection: RunSelectionData,
  savedSchema: z.ZodType<{ format: 1; recipe: TRecipe; created: number }>,
): Promise<TRecipe> {
  const file = path.join(await recipeDirectory(root), ProposalHash.parse(selection.runRef) + '.json');
  const saved = await readValidatedPrivateJsonFile(file, savedSchema);
  if (saved.recipe.source.projectId !== selection.projectId || fingerprint(saved.recipe) !== selection.runRef) {
    throw new IssueError('RECIPE_CHANGED');
  }
  return saved.recipe;
}

export async function writeRecipeAtomically(folder: string, targetPath: string, bytes: Buffer): Promise<void> {
  if (bytes.length > RECIPE_MAX_BYTES) throw new IssueError('RECIPE_TOO_LARGE');
  const tmp = path.join(folder, '.' + randomUUID());
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(bytes);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await link(tmp, targetPath).catch((e) => {
      if (e.code !== 'EEXIST') throw e;
    });
  } finally {
    await unlink(tmp);
  }
  const dir = await open(folder, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function replaceFileAtomically(
  folder: string,
  targetPath: string,
  bytes: Buffer,
  maxBytes = RECIPE_MAX_BYTES * 4,
): Promise<void> {
  if (bytes.length > maxBytes) throw new IssueError('RECIPE_TOO_LARGE');
  const { rename } = await import('node:fs/promises');
  const tmp = path.join(folder, '.' + randomUUID());
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(bytes);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(tmp, targetPath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  const dir = await open(folder, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export function computeStepKey(runRef: string, stage: string): string {
  const h = fingerprint(['production-v1', runRef, stage]);
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

async function ensureNoInterruptedKeyFile(root: string, key: string): Promise<null> {
  try {
    await lstat(path.join(root, 'agent-proposals-v1', fingerprint(key) + '.key'));
  } catch (missing) {
    if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw missing;
  }
  throw new IssueError('RECONCILE_INTERRUPTED_REQUEST');
}

export async function lookupPastStep(
  root: string,
  selection: RunSelectionData,
  kind: ProposalRunStep,
): Promise<PastStepReceipt | null> {
  const key = computeStepKey(selection.runRef, kind);
  try {
    const { receipt, operation } = await lookupRequestKey(root, key);
    const { action } = await loadProposal(root, receipt.requestId);
    const sameProject = 'projectId' in action && action.projectId === selection.projectId;
    if (operation !== kind || !sameProject) throw new IssueError('REQUEST_SCOPE_CHANGED');
    return receipt;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    // A key without a request indicates an interrupted write. Do not replay it.
    return ensureNoInterruptedKeyFile(root, key);
  }
}
