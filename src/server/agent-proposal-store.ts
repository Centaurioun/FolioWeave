import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, link, unlink, mkdir, lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AgentProposal, ProposalHash, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';

export const lifetime = 15 * 60_000;
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function privateDir(root: string) {
  const dir = path.join(await realpath(root), 'agent-proposals-v1');
  await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error('UNSAFE_QUEUE');
  return dir;
}

async function readRecord(file: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1 ||
        stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error('UNSAFE_ENTRY');
    return JSON.parse(await fd.readFile('utf8'));
  } finally { await fd.close(); }
}

async function publish(dir: string, name: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > 65536) throw new Error('PROPOSAL_TOO_LARGE');
  const tmp = path.join(dir, '.' + randomUUID());
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    await link(tmp, path.join(dir, name));
  } finally { await unlink(tmp); }
  const parent = await open(dir, 'r');
  try { await parent.sync(); } finally { await parent.close(); }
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
  try {
    const receipt = ProposalReceipt.parse(await readRecord(path.join(dir, id + '.receipt')));
    if (receipt.requestId !== id) throw new Error('RECEIPT_CHANGED');
    return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await lstat(path.join(dir, id + '.claim'));
    return { requestId: id, state: 'claimed_or_uncertain' as const };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const proposal = await loadProposal(root, id);
  const age = Date.now() - proposal.created;
  return { requestId: id, state: age < 0 || age >= lifetime ? 'expired' as const : 'pending' as const };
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
  return pending.sort((a,b) => a.proposal.created - b.proposal.created);
}

export async function enqueueProposal(root: string, value: AgentProposal) {
  const proposal = AgentProposal.parse(value);
  const dir = await privateDir(root);
  const requestId = fingerprint(proposal);
  const key = fingerprint(proposal.requestKey);
  const request = { requestId, intent: fingerprint(proposal.action) };
  if ((await pendingProposals(root)).length >= 32) throw new Error('QUEUE_FULL');
  try { await publish(dir, key + '.key', request); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = await readRecord(path.join(dir, key + '.key'));
    if (existing.intent !== request.intent) throw new Error('REQUEST_KEY_CONFLICT');
    const previous = await loadProposal(root, existing.requestId);
    if (previous.requestKey !== proposal.requestKey || fingerprint(previous.action) !== request.intent) {
      throw new Error('REQUEST_KEY_CONFLICT');
    }
    return proposalStatus(root, existing.requestId);
  }
  await publish(dir, requestId + '.request', proposal);
  return proposalStatus(root, requestId);
}

// Claims survive crashes. An interrupted action must be reconciled, never replayed.
export async function claimProposal(root: string, requestId: string, actorId: string, decision: string) {
  const dir = await privateDir(root);
  const proposal = await loadProposal(root, requestId);
  if ((await proposalStatus(root, requestId)).state !== 'pending') throw new Error('NOT_PENDING');
  await publish(dir, requestId + '.claim', { requestId, actorId, decision, at: Date.now() });
  return proposal;
}
export async function finishProposal(root: string, value: ProposalReceipt) {
  const receipt = ProposalReceipt.parse(value);
  await publish(await privateDir(root), receipt.requestId + '.receipt', receipt);
  return receipt;
}

export async function appliedCompositionRequests(root: string, projectId: string, cursor?: string) {
  const dir = await privateDir(root);
  const ids: string[] = [];
  for await (const file of await opendir(dir)) {
    if (!file.isFile() || !/^[0-9a-f]{64}\.receipt$/.test(file.name)) continue;
    const id = file.name.slice(0, 64);
    if (cursor && id <= cursor) continue;
    ids.push(id);
    if (ids.length > 64) { ids.sort(); ids.pop(); }
  }
  const items = [];
  let last: string | undefined;
  for (const id of ids.sort()) {
    last = id;
    const receipt = await proposalStatus(root, id);
    if (receipt.state !== 'applied' || receipt.projectId !== projectId || !receipt.compositionId || !receipt.derivativeSha256) continue;
    const { action, created } = await loadProposal(root, id);
    if (action.kind !== 'compose_idml' || action.projectId !== projectId || action.planId !== receipt.planId ||
        action.expectedVersion !== receipt.planVersion) continue;
    items.push({ requestId: id, created, compositionId: receipt.compositionId, planId: action.planId,
      version: action.expectedVersion, layoutSha256: action.layoutSha256, paragraphMappings: action.styles.length,
      characterMappings: action.characterStyles?.length ?? 0 });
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
  const ids: string[] = [];
  for await (const file of await opendir(dir)) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.claim$/.test(file.name)) continue;
    const id = file.name.slice(0, 64);
    if (cursor && id <= cursor) continue;
    ids.push(id);
    if (ids.length > 48) { ids.sort(); ids.pop(); }
  }
  const items = [];
  let last: string | null = null;
  for (const id of ids.sort()) {
    last = id;
    const status = await proposalStatus(root, id);
    if (!['claimed_or_uncertain', 'uncertain', 'partial'].includes(status.state)) continue;
    const proposal = await loadProposal(root, id);
    if (!('projectId' in proposal.action) || proposal.action.projectId !== projectId) continue;
    items.push({ requestId: id, state: status.state, operation: proposal.action.kind,
      created: proposal.created, planId: 'planId' in proposal.action ? proposal.action.planId : null });
    if (items.length === 12) break;
  }
  return { items, nextCursor: ids.length === 48 || items.length === 12 ? last : null };
}
