import {plannedExtension} from '../print-images.ts';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { plannedImageSource } from '../issue-image-plan.ts';
import type { ProjectRepository } from '../repository.ts';
import { fixedPageName } from './fixed-page-assets.ts';
import { IssueError } from './issue.ts';
import { isValidLinkMtimeMs, readBounded, sha256Hex } from './delivery-files.ts';

type DraftSource = { repo: ProjectRepository; plan: VersionedIssuePlan; runDir: string };
type Asset = { fileId: string; sourceSha256: string };

function fixedLink(ctx: DraftSource, row: Asset) {
  const file = ctx.repo.getFile(row.fileId);
  if (file?.projectId !== ctx.plan.projectId || file.kind !== 'pdf' || file.sha256 !== row.sourceSha256) {
    throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  }
  const bytes = ctx.repo.getFileBuffer(row.fileId);
  if (!bytes || bytes.length !== file.sizeBytes || sha256Hex(bytes) !== file.sha256) {
    throw new IssueError('FIXED_PAGE_SOURCE_CHANGED');
  }
  return { name: 'Links/' + fixedPageName(file.sha256), sha256: file.sha256, sizeBytes: file.sizeBytes };
}

function plannedLink(ctx: DraftSource, row: Asset) {
  const file = plannedImageSource(ctx.repo, ctx.plan.projectId, row.fileId, row.sourceSha256);
  const suffix = '.' + plannedExtension(file.mimeType);
  return { name: 'Links/fw-' + file.sha256 + suffix, sha256: file.sha256, sizeBytes: file.sizeBytes };
}

async function stampedLink(runDir: string, link: ReturnType<typeof plannedLink>) {
  const target = path.join(runDir, link.name);
  let mtimeMs: number | undefined;
  if (await realpath(target) !== target) throw new IssueError('NATIVE_DRAFT_LINK_CHANGED');
  const bytes = await readBounded({
    path: target, limit: Math.min(link.sizeBytes, 128 * 1024 * 1024), captureTime: ms => { mtimeMs = ms; },
  });
  if (!isValidLinkMtimeMs(mtimeMs) || bytes.length !== link.sizeBytes || sha256Hex(bytes) !== link.sha256) {
    throw new IssueError('NATIVE_DRAFT_LINK_CHANGED');
  }
  return { ...link, mtimeMs };
}

export async function inspectDraftLinks(ctx: DraftSource, fixed: readonly Asset[]) {
  const placements = [
    ...(ctx.plan.plannedImages ?? []).map(row => plannedLink(ctx, row)),
    ...fixed.map(row => fixedLink(ctx, row)),
  ];
  const unique = new Map(placements.map(entry => [entry.name, entry]));
  const links = [];
  for (const entry of unique.values()) links.push(await stampedLink(ctx.runDir, entry));
  return {
    links, placements: placements.length, placementNames: placements.map(entry => entry.name),
    digest: fingerprint(['native-draft-links-v1', placements, links]),
  };
}
