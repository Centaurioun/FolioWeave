import type { z } from 'zod';
import { RevisionPage, type RevisionPageRequest } from '../../packages/contracts/src/agent-proposals.ts';
import type { DocxFidelityBlock } from '../../packages/docx-core/src/compiler/ir-types.ts';
import type { ProjectRepository } from './repository.ts';
import { loadProposal, proposalStatus } from './agent-proposal-store.ts';
import { proposalBaseline } from './agent-proposal-actions.ts';
import { compareManuscripts } from './manuscript-revisions.ts';

function excerpt(blocks: DocxFidelityBlock[], start: number, count: number, offset: number, part: number) {
  if (offset >= count) return null;
  const number = start + offset;
  const block = blocks[number - 1];
  const runs = block.kind === 'paragraph' ? block.runs : [];
  let text = '', points = 0;
  for (const point of block.text) {
    if (Math.floor(points / 2048) === part) text += point;
    points++;
  }
  return {
    number, text, kind: block.kind, parts: Math.max(1, Math.ceil(points / 2048)),
    style: block.kind === 'paragraph' ? block.styleName?.slice(0, 128) ?? null : null,
    bold: runs.some(r => r.formatting.bold), italic: runs.some(r => r.formatting.italic),
    underline: runs.some(r => r.formatting.underline),
  };
}

// Local paired UI only. No excerpts enter proposal records, receipts or MCP responses.
export async function localRevisionPage(repo: ProjectRepository, root: string, input: z.infer<typeof RevisionPageRequest>) {
  const { requestId, position, range, block, part } = input;
  const { action, before } = await loadProposal(root, requestId);
  if (action.kind !== 'revise_issue' || (await proposalStatus(root, requestId)).state !== 'pending' ||
      proposalBaseline(repo, action) !== before) throw new Error('STALE');
  const plan = repo.getIssuePlan(action.planId);
  const item = plan?.articles.find(a => a.position === position);
  const source = item && repo.getArticle(item.articleId);
  const replacement = action.replacements.find(r => r.position === position);
  if (!source || !replacement || plan?.version !== action.expectedVersion || plan.projectId !== action.projectId ||
      source.sourceSha256 !== replacement.originalSha256) throw new Error('STALE');
  let left: DocxFidelityBlock[] = [], right: DocxFidelityBlock[] = [];
  const { changes } = await compareManuscripts(repo, action.projectId,
    { fileId: source.sourceFileId, sourceSha256: source.sourceSha256 }, replacement,
    (a, b) => { left = a; right = b; });
  const row = changes[range];
  if (!row || block >= Math.max(row.originalCount, row.revisedCount)) throw new Error('INVALID_RANGE');
  const original = excerpt(left, row.originalStart, row.originalCount, block, part);
  const revised = excerpt(right, row.revisedStart, row.revisedCount, block, part);
  const parts = Math.max(original?.parts ?? 0, revised?.parts ?? 0);
  if (part >= parts || (await proposalStatus(root, requestId)).state !== 'pending' ||
      proposalBaseline(repo, action) !== before) throw new Error('STALE');
  return RevisionPage.parse({ original, revised, parts, ranges: changes.length,
    blocks: Math.max(row.originalCount, row.revisedCount), kind: row.kind });
}
