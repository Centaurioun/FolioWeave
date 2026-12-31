import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import {
  inspectIdmlArchiveSession,
  scanArchiveXmlEntries,
  type ValidatedArchiveSession,
} from '../../packages/idml-core/src/index.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { imagePlanState, imageTargets, plannedImageSource } from './issue-image-plan.ts';
import type { ProjectRepository } from './repository.ts';

type PlannedImageRow = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ImageFrame = ReturnType<typeof imageTargets> extends Map<string, infer V> ? V : never;

interface LinkBuildState {
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  source: ValidatedArchiveSession;
  frames: Map<string, ImageFrame>;
  actual: Map<string, ImageFrame>;
  xml: Map<string, string>;
  edits: Map<string, Buffer>;
  images: Map<string, Buffer>;
  desired: Map<string, string>;
  totalBytes: number;
}

const MAX_IMAGE_DELIVERY_BYTES = 128 * 1024 * 1024;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const date = new Date('2000-01-01T00:00:00Z');

function validateImageApprovals(
  report: IdmlInspectionReport | undefined,
  rows: readonly PlannedImageRow[],
  approved: readonly string[],
): asserts report is IdmlInspectionReport {
  if (!report || report.status !== 'parsed') throw new Error('IMAGE_APPROVAL_CHANGED');
  const approvals = new Set(approved);
  const distinctSources = new Set(rows.map((row) => row.sourceSha256));
  if (!rows.length || approvals.size !== approved.length) throw new Error('IMAGE_APPROVAL_CHANGED');
  if (approvals.size !== distinctSources.size) throw new Error('IMAGE_APPROVAL_CHANGED');
  if (!rows.every((row) => approvals.has(row.sourceSha256))) throw new Error('IMAGE_APPROVAL_CHANGED');
}

function hasMatchingLinkGeometry(
  frame: ImageFrame,
  target: ImageFrame,
  desired: ReadonlyMap<string, string>,
): boolean {
  if (target.pageId !== frame.pageId || target.spreadId !== frame.spreadId) return false;
  if (desired.has(frame.frameId)) return false;
  return JSON.stringify(target.worldBounds) === JSON.stringify(frame.worldBounds);
}

function hasMatchingManuscriptForRow(state: LinkBuildState, row: PlannedImageRow): boolean {
  const item = imagePlanState(state.plan, state.report, row);
  if (!item) return false;
  return state.repo.getArticle(item.articleId)?.sourceSha256 === row.manuscriptSha256;
}

function hasMatchingLinkUri(frame: ImageFrame, target: ImageFrame): boolean {
  return Boolean(target.linkedResourceUri) && target.linkedResourceUri === frame.linkedResourceUri;
}

function resolveValidatedLinkTarget(state: LinkBuildState, row: PlannedImageRow): ImageFrame {
  if (!hasMatchingManuscriptForRow(state, row)) throw new Error('IMAGE_LINK_TARGET_UNAVAILABLE');
  const frame = state.frames.get(row.frameRef);
  const target = frame ? state.actual.get(frame.frameId) : undefined;
  if (!frame || !target) throw new Error('IMAGE_LINK_TARGET_UNAVAILABLE');
  if (!hasMatchingLinkGeometry(frame, target, state.desired) || !hasMatchingLinkUri(frame, target)) {
    throw new Error('IMAGE_LINK_TARGET_UNAVAILABLE');
  }
  return target;
}

function replaceUniqueLinkUri(text: string, oldUri: string, nextUri: string): Buffer {
  const token = 'LinkResourceURI="' + oldUri + '"';
  const index = text.indexOf(token);
  if (index < 1 || !/\s/.test(text[index - 1])) {
    throw new Error('AMBIGUOUS_IMAGE_LINK');
  }
  if (text.indexOf(token, index + token.length) !== -1) {
    throw new Error('AMBIGUOUS_IMAGE_LINK');
  }
  return Buffer.from(text.slice(0, index) + 'LinkResourceURI="' + nextUri + '"' + text.slice(index + token.length));
}

function recordLinkedImageBytes(
  state: LinkBuildState,
  name: string,
  file: ReturnType<typeof plannedImageSource>,
): void {
  if (state.images.has(name)) return;
  const bytes = state.repo.getFileBuffer(file.fileId);
  if (!bytes || sha(bytes) !== file.sha256) throw new Error('IMAGE_CHANGED');
  state.totalBytes += bytes.length;
  if (state.totalBytes > MAX_IMAGE_DELIVERY_BYTES) throw new Error('IMAGE_DELIVERY_LIMIT');
  state.images.set(name, Buffer.from(bytes));
}

function resolveEditableSpreadBuffer(state: LinkBuildState, spreadId: string): { spreadPath: string; raw: Buffer } {
  const spread = state.source.report.spreads.find(
    (s) => s.spreadId === spreadId && s.spreadType === 'document-spread',
  );
  if (!spread || !spread.filePath.startsWith('Spreads/')) {
    throw new Error('IMAGE_SPREAD_UNAVAILABLE');
  }
  const spreadPath = spread.filePath;
  const edited = state.edits.get(spreadPath);
  if (edited) return { spreadPath, raw: edited };
  const raw = state.source.entries.get(spreadPath)?.buffer;
  if (!raw || raw.toString('utf8') !== state.xml.get(spreadPath)) {
    throw new Error('UNSUPPORTED_SPREAD_ENCODING');
  }
  return { spreadPath, raw };
}

function applyImageLinkRow(state: LinkBuildState, row: PlannedImageRow): void {
  const target = resolveValidatedLinkTarget(state, row);
  const file = plannedImageSource(state.repo, state.plan.projectId, row.fileId, row.sourceSha256);
  const ext = file.mimeType === 'image/png' ? 'png' : 'jpg';
  const oldUri = target.linkedResourceUri!;
  const extPattern = ext === 'png' ? /\.png$/i : /\.jpe?g$/i;
  if (!extPattern.test(oldUri) || /[<>"'&\r\n]/.test(oldUri)) {
    throw new Error('INCOMPATIBLE_LINK_TYPE');
  }
  const name = 'Links/fw-' + file.sha256 + '.' + ext;
  const nextUri = 'file:' + name;
  const { spreadPath, raw } = resolveEditableSpreadBuffer(state, target.spreadId);
  state.edits.set(spreadPath, replaceUniqueLinkUri(raw.toString('utf8'), oldUri, nextUri));
  state.desired.set(target.frameId, nextUri);
  recordLinkedImageBytes(state, name, file);
}

function compareIdmlEntryPaths(a: string, b: string): number {
  if (a === 'mimetype') return -1;
  if (b === 'mimetype') return 1;
  return a.localeCompare(b);
}

async function packSortedIdmlArchive(
  source: ValidatedArchiveSession,
  edits: ReadonlyMap<string, Buffer>,
): Promise<Buffer> {
  const zip = new JSZip();
  const entries = [...source.entries].sort(([a], [b]) => compareIdmlEntryPaths(a, b));
  if (entries[0]?.[0] !== 'mimetype') throw new Error('MISSING_MIMETYPE');
  for (const [entryPath, entry] of entries) {
    zip.file(entryPath, edits.get(entryPath) ?? entry.buffer, {
      date,
      compression: entryPath === 'mimetype' ? 'STORE' : 'DEFLATE',
      createFolders: false,
    });
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

function verifyLinkedCopyEntries(
  source: ValidatedArchiveSession,
  output: ValidatedArchiveSession,
  edits: ReadonlyMap<string, Buffer>,
): void {
  for (const [entryPath, entry] of source.entries) {
    if (!output.entries.get(entryPath)?.buffer.equals(edits.get(entryPath) ?? entry.buffer)) {
      throw new Error('UNEXPECTED_ENTRY_CHANGE');
    }
  }
}

function assertImageFrameLinkUnchanged(
  prior: IdmlInspectionReport['imageFrames'][number],
  after: IdmlInspectionReport['imageFrames'][number],
  desired: ReadonlyMap<string, string>,
): void {
  const expectedUri = desired.get(prior.frameId) ?? prior.linkedResourceUri;
  if (prior.frameId !== after.frameId || prior.spreadId !== after.spreadId) {
    throw new Error('LINK_REVIEW_FAILED');
  }
  if (after.linkedResourceUri !== expectedUri) {
    throw new Error('LINK_REVIEW_FAILED');
  }
}

function verifyLinkedCopyImageFrames(
  source: ValidatedArchiveSession,
  output: ValidatedArchiveSession,
  desired: ReadonlyMap<string, string>,
): void {
  for (const [index, prior] of source.report.imageFrames.entries()) {
    assertImageFrameLinkUnchanged(prior, output.report.imageFrames[index], desired);
  }
}

function verifyLinkedCopyOutput(
  source: ValidatedArchiveSession,
  output: ValidatedArchiveSession,
  edits: ReadonlyMap<string, Buffer>,
  desired: ReadonlyMap<string, string>,
): void {
  if (output.report.status !== 'parsed' || output.entries.size !== source.entries.size) {
    throw new Error('LINKED_COPY_INVALID');
  }
  if (output.report.imageFrames.length !== source.report.imageFrames.length) {
    throw new Error('LINKED_COPY_INVALID');
  }
  verifyLinkedCopyEntries(source, output, edits);
  verifyLinkedCopyImageFrames(source, output, desired);
}

export async function buildLinkedCopy(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  layoutId: string,
  derivative: Buffer,
  approved: readonly string[],
) {
  const report = repo.getIdmlReport(layoutId);
  const rows = plan.plannedImages ?? [];
  validateImageApprovals(report, rows, approved);

  const source = await inspectIdmlArchiveSession(derivative, { fileId: 'input-copy', fileName: 'input.idml' });
  const state: LinkBuildState = {
    repo,
    plan,
    report,
    source,
    frames: imageTargets(report),
    actual: new Map([...imageTargets(source.report).values()].map((frame) => [frame.frameId, frame])),
    xml: scanArchiveXmlEntries(source.entries),
    edits: new Map<string, Buffer>(),
    images: new Map<string, Buffer>(),
    desired: new Map<string, string>(),
    totalBytes: 0,
  };
  for (const row of rows) {
    applyImageLinkRow(state, row);
  }

  const bytes = await packSortedIdmlArchive(source, state.edits);
  const output = await inspectIdmlArchiveSession(bytes, { fileId: 'linked-copy', fileName: 'linked.idml' });
  verifyLinkedCopyOutput(source, output, state.edits, state.desired);
  return { bytes, sha256: sha(bytes), images: state.images, changes: state.desired.size };
}
