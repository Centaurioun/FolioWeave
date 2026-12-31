import JSZip from 'jszip';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import type { DocxFidelityBlock } from '../../packages/docx-core/src/compiler/ir-types.ts';
import { compareManuscripts } from './manuscript-revisions.ts';
import type { ProjectRepository } from './repository.ts';
import {
  appendEqualCountPatches,
  applyXmlPatches,
  assertSharedStylePartsIdentical,
  buildCountMismatchPatch,
  DOCUMENT_XML_PATH,
  readAndValidateWordPackage,
  refuseManualWordRevision,
  sha256,
  verifyRebuiltRevisionPackage,
  type RevisionPatch,
} from './neon106/selective-word-revision-helpers.ts';

const source = z.object({ fileId: ProposalId, sourceSha256: ProposalHash }).strict();
export const SelectiveRevision = z.object({
  projectId: ProposalId,
  original: source,
  revised: source,
  ranges: z.array(z.number().int().min(0).max(1000000)).min(1).max(100),
  approvedDigest: ProposalHash.optional(),
}).strict();

function hasRevisionBlockingDiff(
  summary: Awaited<ReturnType<typeof compareManuscripts>>['summary'],
): boolean {
  if (summary.needsObjectReview || summary.noteRecordsDiffer) return true;
  return Boolean(summary.media.added || summary.media.removed || summary.media.unresolved);
}

export async function selectiveWordRevision(repo: ProjectRepository, input: z.infer<typeof SelectiveRevision>) {
  const { projectId, original, revised, ranges } = input;
  if (new Set(ranges).size !== ranges.length || original.sourceSha256 === revised.sourceSha256 ||
      repo.getProject(projectId)?.isSampleData !== false) {
    refuseManualWordRevision();
  }
  let oldBlocks: DocxFidelityBlock[] = [];
  let newBlocks: DocxFidelityBlock[] = [];
  const diff = await compareManuscripts(repo, projectId, original, revised, (a, b) => {
    oldBlocks = a;
    newBlocks = b;
  });
  const first = repo.getFileBuffer(original.fileId);
  const second = repo.getFileBuffer(revised.fileId);
  if (!first || !second || hasRevisionBlockingDiff(diff.summary)) refuseManualWordRevision();

  const base = await readAndValidateWordPackage(first, original.sourceSha256);
  const next = await readAndValidateWordPackage(second, revised.sourceSha256);
  if (oldBlocks.length !== base.nodes.length || newBlocks.length !== next.nodes.length) {
    refuseManualWordRevision();
  }
  assertSharedStylePartsIdentical(base.entries, next.entries);

  const expected = [...oldBlocks];
  const patches: RevisionPatch[] = [];
  let affected = 0;
  for (const index of [...ranges].sort((a, b) => b - a)) {
    const change = diff.changes[index];
    if (!change || !(change.originalCount || change.revisedCount)) refuseManualWordRevision();
    affected += Math.max(change.originalCount, change.revisedCount);
    if (affected > 100) refuseManualWordRevision();
    if (change.originalCount !== change.revisedCount) {
      patches.push(buildCountMismatchPatch({ change, base, next, oldBlocks, newBlocks, expected }));
      continue;
    }
    appendEqualCountPatches({ change, base, next, oldBlocks, newBlocks, expected, patches });
  }
  if (!expected.length) refuseManualWordRevision();

  const modifiedXml = applyXmlPatches(base.xml, patches);
  const digest = sha256(JSON.stringify([projectId, original, revised, ranges, sha256(modifiedXml)]));
  if (!input.approvedDigest) {
    const excerpts = patches.map(({ position, beforeCount, afterCount, previous, replacement }) => ({
      position, beforeCount, afterCount, previous, replacement,
    }));
    if (Buffer.byteLength(JSON.stringify(excerpts)) > 256 * 1024) refuseManualWordRevision();
    return { kind: 'preview' as const, digest, excerpts };
  }
  if (input.approvedDigest !== digest) refuseManualWordRevision();

  const zip = new JSZip();
  for (const [name, entry] of base.entries) {
    zip.file(name, name === DOCUMENT_XML_PATH ? modifiedXml : entry.buffer, {
      date: new Date('2000-01-01T00:00:00Z'),
      createFolders: false,
    });
  }
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await verifyRebuiltRevisionPackage({ bytes, baseEntries: base.entries, modifiedXml, expected });
  return { kind: 'copy' as const, bytes, sha256: sha256(bytes), validationStatus: 'structural' as const };
}
