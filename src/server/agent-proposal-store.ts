import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, unlink, mkdir, lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AgentProposal, ProposalHash, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { fencedLinkNewFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export interface ProposalWriteOptions {
  fenceToken?: WriterFenceToken;
}

export const lifetime = 15 * 60_000;
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const INTERRUPTED_STATES = new Set(['claimed_or_uncertain', 'uncertain', 'partial']);

function isOwnerPrivateMode(stat: Stats): boolean {
  return stat.uid === process.getuid!() && (stat.mode & 0o077) === 0;
}

function isSafeRecordStat(stat: Stats): boolean {
  return stat.isFile() && stat.size <= 65536 && stat.nlink === 1 && isOwnerPrivateMode(stat);
}

function isErrorCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

async function privateDir(root: string): Promise<string> {
  const dir = path.join(await realpath(root), 'agent-proposals-v1');
  await mkdir(dir, { mode: 0o700 }).catch((error) => {
    if (!isErrorCode(error, 'EEXIST')) throw error;
  });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || !isOwnerPrivateMode(stat)) throw new Error('UNSAFE_QUEUE');
  return dir;
}

async function readRecord(file: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!isSafeRecordStat(stat)) throw new Error('UNSAFE_ENTRY');
    return JSON.parse(await fd.readFile('utf8'));
  } finally {
    await fd.close();
  }
}

async function publish(dir: string, name: string, value: unknown, options?: ProposalWriteOptions): Promise<void> {
  assertWriterFenceToken(options?.fenceToken);
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > 65536) throw new Error('PROPOSAL_TOO_LARGE');
  await fencedLinkNewFile({
    targetPath: path.join(dir, name),
    tempPath: path.join(dir, '.' + randomUUID()),
    content: bytes,
    directoryPath: dir,
    fenceToken: options?.fenceToken,
    mode: 0o600,
  });
}

async function readOptionalReceipt(dir: string, id: string): Promise<ProposalReceipt | null> {
  try {
    const receipt = ProposalReceipt.parse(await readRecord(path.join(dir, id + '.receipt')));
    if (receipt.requestId !== id) throw new Error('RECEIPT_CHANGED');
    return receipt;
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null;
    throw error;
  }
}

async function hasClaimFile(dir: string, id: string): Promise<boolean> {
  try {
    await lstat(path.join(dir, id + '.claim'));
    return true;
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function collectBoundedIds(
  dir: string,
  pattern: RegExp,
  limit: number,
  cursor?: string,
): Promise<string[]> {
  const ids: string[] = [];
  for await (const file of await opendir(dir)) {
    if (!file.isFile() || !pattern.test(file.name)) continue;
    const id = file.name.slice(0, 64);
    if (cursor && id <= cursor) continue;
    ids.push(id);
    if (ids.length > limit) {
      ids.sort();
      ids.pop();
    }
  }
  return ids.sort();
}

export async function loadProposal(root: string, requestId: string) {
  const dir = await privateDir(root);
  const id = ProposalHash.parse(requestId);
  const proposal = AgentProposal.parse(await readRecord(path.join(dir, id + '.request')));
  if (fingerprint(proposal) !== id) throw new Error('PROPOSAL_CHANGED');
  return proposal;
}

export async function proposalStatus(root: string, requestId: string) {
  const dir = await privateDir(root);
  const id = ProposalHash.parse(requestId);
  const receipt = await readOptionalReceipt(dir, id);
  if (receipt) return receipt;
  if (await hasClaimFile(dir, id)) {
    return { requestId: id, state: 'claimed_or_uncertain' as const };
  }
  const proposal = await loadProposal(root, id);
  const age = Date.now() - proposal.created;
  return { requestId: id, state: age < 0 || age >= lifetime ? ('expired' as const) : ('pending' as const) };
}

export async function pendingProposals(root: string) {
  const dir = await privateDir(root);
  const pending: Array<{ requestId: string; proposal: AgentProposal }> = [];
  for await (const file of await opendir(dir)) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.request$/.test(file.name)) continue;
    const requestId = file.name.slice(0, 64);
    if ((await proposalStatus(root, requestId)).state !== 'pending') continue;
    pending.push({ requestId, proposal: await loadProposal(root, requestId) });
    if (pending.length === 32) break;
  }
  return pending.sort((a, b) => a.proposal.created - b.proposal.created);
}

// A project creation has no projectId yet. Include surviving claims so a
// restart cannot turn an uncertain creation back into a fresh recommendation.
export async function unresolvedProjectCreations(root: string) {
  const dir = await privateDir(root);
  const requests = [];
  for await (const file of await opendir(dir)) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.request$/.test(file.name)) continue;
    const requestId = file.name.slice(0,64);
    const {state} = await proposalStatus(root,requestId);
    if (state !== 'pending' && !INTERRUPTED_STATES.has(state)) continue;
    const proposal = await loadProposal(root,requestId);
    if (proposal.action.kind !== 'create_project') continue;
    requests.push({requestId, state, operation:proposal.action.kind, expiresAt:proposal.created+lifetime});
    if (requests.length === 32) break;
  }
  return requests.sort((a,b)=>a.expiresAt-b.expiresAt);
}

async function resolveExistingEnqueueKey(
  root: string,
  dir: string,
  entry: { key: string; intent: string; requestKey: string },
) {
  const existing = await readRecord(path.join(dir, entry.key + '.key'));
  if (existing.intent !== entry.intent) throw new Error('REQUEST_KEY_CONFLICT');
  const previous = await loadProposal(root, existing.requestId);
  if (previous.requestKey !== entry.requestKey || fingerprint(previous.action) !== entry.intent) {
    throw new Error('REQUEST_KEY_CONFLICT');
  }
  return proposalStatus(root, existing.requestId);
}

export async function enqueueProposal(root: string, value: AgentProposal, options?: ProposalWriteOptions) {
  assertWriterFenceToken(options?.fenceToken);
  const proposal = AgentProposal.parse(value);
  const dir = await privateDir(root);
  const requestId = fingerprint(proposal);
  const key = fingerprint(proposal.requestKey);
  const request = { requestId, intent: fingerprint(proposal.action) };
  if ((await pendingProposals(root)).length >= 32) {
    try { return await resolveExistingEnqueueKey(root,dir,{...request,key,requestKey:proposal.requestKey}); }
    catch (error) {
      if (!isErrorCode(error,'ENOENT')) throw error;
      throw new Error('QUEUE_FULL');
    }
  }
  try {
    await publish(dir, key + '.key', request, options);
  } catch (error) {
    if (!isErrorCode(error, 'EEXIST')) throw error;
    return resolveExistingEnqueueKey(root, dir, {
      key,
      intent: request.intent,
      requestKey: proposal.requestKey,
    });
  }
  await publish(dir, requestId + '.request', proposal, options);
  return proposalStatus(root, requestId);
}

// Claims survive crashes. An interrupted action must be reconciled, never replayed.
export async function claimProposal(
  root: string,
  requestId: string,
  actorId: string,
  decision: string,
  options?: ProposalWriteOptions,
) {
  assertWriterFenceToken(options?.fenceToken);
  const dir = await privateDir(root);
  const proposal = await loadProposal(root, requestId);
  if ((await proposalStatus(root, requestId)).state !== 'pending') throw new Error('NOT_PENDING');
  await publish(dir, requestId + '.claim', { requestId, actorId, decision, at: Date.now() }, options);
  return proposal;
}

export async function finishProposal(root: string, value: ProposalReceipt, options?: ProposalWriteOptions) {
  assertWriterFenceToken(options?.fenceToken);
  const receipt = ProposalReceipt.parse(value);
  await publish(await privateDir(root), receipt.requestId + '.receipt', receipt, options);
  return receipt;
}

function isAppliedProjectCompositionReceipt(
  receipt: Awaited<ReturnType<typeof proposalStatus>>,
  projectId: string,
): receipt is ProposalReceipt & { state: 'applied'; compositionId: string; derivativeSha256: string } {
  return (
    receipt.state === 'applied' &&
    receipt.projectId === projectId &&
    Boolean(receipt.compositionId) &&
    Boolean(receipt.derivativeSha256)
  );
}

function isMatchingComposeAction(
  action: AgentProposal['action'],
  receipt: ProposalReceipt,
  projectId: string,
): action is Extract<AgentProposal['action'], { kind: 'compose_idml' }> {
  if (action.kind !== 'compose_idml' || action.projectId !== projectId) return false;
  return action.planId === receipt.planId && action.expectedVersion === receipt.planVersion;
}

export async function appliedCompositionRequests(root: string, projectId: string, cursor?: string) {
  const dir = await privateDir(root);
  const ids = await collectBoundedIds(dir, /^[0-9a-f]{64}\.receipt$/, 64, cursor);
  const items = [];
  let last: string | undefined;
  for (const id of ids) {
    last = id;
    const receipt = await proposalStatus(root, id);
    if (!isAppliedProjectCompositionReceipt(receipt, projectId)) continue;
    const { action, created } = await loadProposal(root, id);
    if (!isMatchingComposeAction(action, receipt, projectId)) continue;
    items.push({
      requestId: id,
      created,
      compositionId: receipt.compositionId,
      planId: action.planId,
      version: action.expectedVersion,
      layoutSha256: action.layoutSha256,
      paragraphMappings: action.styles.length,
      characterMappings: action.characterStyles?.length ?? 0,
    });
    if (items.length === 10) break;
  }
  return { items, nextCursor: ids.length === 64 || items.length === 10 ? last ?? null : null };
}

export async function lookupRequestKey(root: string, requestKey: string) {
  const dir = await privateDir(root);
  const entry = await readRecord(path.join(dir, fingerprint(requestKey) + '.key'));
  const id = ProposalHash.parse(entry.requestId);
  const proposal = await loadProposal(root, id);
  if (proposal.requestKey !== requestKey || fingerprint(proposal.action) !== entry.intent) {
    throw new Error('REQUEST_KEY_CONFLICT');
  }
  return { receipt: await proposalStatus(root, id), operation: proposal.action.kind };
}

export async function interruptedRequests(root: string, projectId: string, cursor?: string) {
  const dir = await privateDir(root);
  const ids = await collectBoundedIds(dir, /^[a-f0-9]{64}\.claim$/, 48, cursor);
  const items = [];
  let last: string | null = null;
  for (const id of ids) {
    last = id;
    const status = await proposalStatus(root, id);
    if (!INTERRUPTED_STATES.has(status.state)) continue;
    const proposal = await loadProposal(root, id);
    if (!('projectId' in proposal.action) || proposal.action.projectId !== projectId) continue;
    items.push({
      requestId: id,
      state: status.state,
      operation: proposal.action.kind,
      created: proposal.created,
      planId: 'planId' in proposal.action ? proposal.action.planId : null,
    });
    if (items.length === 12) break;
  }
  return { items, nextCursor: ids.length === 48 || items.length === 12 ? last : null };
}

export interface DraftWriterAnnouncementOptions {
  lockPath?: string;
  lockDev?: number;
  lockIno?: number;
  port?: number;
  fenceToken?: WriterFenceToken;
}

export interface DraftWriterStatus {
  running: boolean;
  pid?: number;
  startedAt?: number;
  port?: number;
  lockPath?: string;
}

function isLockIdentityPresent(marker: Record<string, unknown>): Promise<boolean> {
  if (
    typeof marker.lockPath !== 'string' ||
    !Number.isSafeInteger(marker.lockDev) ||
    !Number.isSafeInteger(marker.lockIno)
  ) {
    return Promise.resolve(true);
  }
  return lstat(marker.lockPath)
    .then(
      (stat) =>
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        Number(stat.dev) === marker.lockDev &&
        Number(stat.ino) === marker.lockIno,
      () => false,
    );
}

// Discovery only. A marker cannot authorize an operation or create a receipt.
export async function readDraftWriterStatus(root: string): Promise<DraftWriterStatus> {
  try {
    const directory = path.join(await realpath(root), 'agent-proposals-v1');
    const info = await lstat(directory);
    if (!info.isDirectory() || !isOwnerPrivateMode(info)) return { running: false };
    const marker = await readRecord(path.join(directory, 'automatic-writer.json')) as Record<string, unknown>;
    if (!Number.isSafeInteger(marker.pid) || (marker.pid as number) <= 0) return { running: false };
    process.kill(marker.pid as number, 0);
    if (!(await isLockIdentityPresent(marker))) return { running: false };
    return {
      running: true,
      pid: marker.pid as number,
      ...(typeof marker.startedAt === 'number' ? { startedAt: marker.startedAt } : {}),
      ...(typeof marker.port === 'number' ? { port: marker.port } : {}),
      ...(typeof marker.lockPath === 'string' ? { lockPath: marker.lockPath } : {}),
    };
  } catch {
    return { running: false };
  }
}

export async function localDraftWriterRunning(root: string) {
  return (await readDraftWriterStatus(root)).running;
}

export async function announceDraftWriter(root: string, options: DraftWriterAnnouncementOptions = {}) {
  assertWriterFenceToken(options.fenceToken);
  const directory = await privateDir(root);
  const name = 'automatic-writer.json';
  const file = path.join(directory, name);
  const startedAt = Date.now();
  // The exclusive workspace lease has already been acquired.
  await unlink(file).catch(error => { if (!isErrorCode(error, 'ENOENT')) throw error; });
  await publish(directory, name, {
    pid: process.pid,
    startedAt,
    ...(options.lockPath ? { lockPath: options.lockPath } : {}),
    ...(options.lockDev !== undefined ? { lockDev: options.lockDev } : {}),
    ...(options.lockIno !== undefined ? { lockIno: options.lockIno } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
  }, { fenceToken: options.fenceToken });
  const publishedStat = await lstat(file).catch(() => null);
  return async () => {
    try {
      const current = await lstat(file);
      if (
        publishedStat &&
        (Number(current.dev) !== Number(publishedStat.dev) || Number(current.ino) !== Number(publishedStat.ino))
      ) {
        return;
      }
      await unlink(file);
    } catch {
      /* ignore if already removed */
    }
  };
}
