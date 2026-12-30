import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { inspectIdmlArchiveSession, scanArchiveXmlEntries } from '../../packages/idml-core/src/index.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { imagePlanState, imageTargets, plannedImageSource } from './issue-image-plan.ts';
import type { ProjectRepository } from './repository.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const date = new Date('2000-01-01T00:00:00Z');

export async function buildLinkedCopy(repo: ProjectRepository, plan: VersionedIssuePlan, layoutId: string,
  derivative: Buffer, approved: readonly string[]) {
  const report = repo.getIdmlReport(layoutId);
  const rows = plan.plannedImages ?? [];
  const approvals = new Set(approved);
  if (!report || report.status !== 'parsed' || !rows.length || approvals.size !== approved.length ||
      approvals.size !== new Set(rows.map(row => row.sourceSha256)).size ||
      rows.some(row => !approvals.has(row.sourceSha256))) throw new Error('IMAGE_APPROVAL_CHANGED');
  const source = await inspectIdmlArchiveSession(derivative, { fileId: 'input-copy', fileName: 'input.idml' });
  const frames = imageTargets(report);
  const actual = new Map([...imageTargets(source.report).values()].map(frame => [frame.frameId, frame]));
  const xml = scanArchiveXmlEntries(source.entries);
  const edits = new Map<string, Buffer>();
  const images = new Map<string, Buffer>();
  const desired = new Map<string, string>();
  let totalBytes = 0;
  for (const row of rows) {
    const item = imagePlanState(plan, report, row);
    const frame = frames.get(row.frameRef);
    const target = frame && actual.get(frame.frameId);
    if (!item || !frame || !target || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256 ||
        target.pageId !== frame.pageId || target.spreadId !== frame.spreadId || desired.has(frame.frameId) ||
        JSON.stringify(target.worldBounds) !== JSON.stringify(frame.worldBounds) ||
        !target.linkedResourceUri || target.linkedResourceUri !== frame.linkedResourceUri) {
      throw new Error('IMAGE_LINK_TARGET_UNAVAILABLE');
    }
    const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
    const ext = file.mimeType === 'image/png' ? 'png' : 'jpg';
    const old = target.linkedResourceUri;
    if (!(ext === 'png' ? /\.png$/i : /\.jpe?g$/i).test(old) || /[<>"'&\r\n]/.test(old)) {
      throw new Error('INCOMPATIBLE_LINK_TYPE');
    }
    const name = 'Links/fw-' + file.sha256 + '.' + ext;
    const next = 'file:' + name;
    const spread = source.report.spreads.find(s => s.spreadId === target.spreadId && s.spreadType === 'document-spread');
    if (!spread || !spread.filePath.startsWith('Spreads/')) throw new Error('IMAGE_SPREAD_UNAVAILABLE');
    const path = spread.filePath;
    const raw = edits.get(path) ?? source.entries.get(path)?.buffer;
    if (!raw || (!edits.has(path) && raw.toString('utf8') !== xml.get(path))) throw new Error('UNSUPPORTED_SPREAD_ENCODING');
    const text = raw.toString('utf8');
    const token = 'LinkResourceURI="' + old + '"';
    const index = text.indexOf(token);
    if (index < 1 || text.indexOf(token, index + token.length) !== -1 || !/\s/.test(text[index - 1])) {
      throw new Error('AMBIGUOUS_IMAGE_LINK');
    }
    edits.set(path, Buffer.from(text.slice(0, index) + 'LinkResourceURI="' + next + '"' + text.slice(index + token.length)));
    desired.set(target.frameId, next);
    if (!images.has(name)) {
      const bytes = repo.getFileBuffer(file.fileId);
      if (!bytes || sha(bytes) !== file.sha256) throw new Error('IMAGE_CHANGED');
      totalBytes += bytes.length;
      if (totalBytes > 128 * 1024 * 1024) throw new Error('IMAGE_DELIVERY_LIMIT');
      images.set(name, Buffer.from(bytes));
    }
  }
  const zip = new JSZip();
  const entries = [...source.entries].sort(([a], [b]) => a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b));
  if (entries[0]?.[0] !== 'mimetype') throw new Error('MISSING_MIMETYPE');
  for (const [path, entry] of entries) zip.file(path, edits.get(path) ?? entry.buffer,
    { date, compression: path === 'mimetype' ? 'STORE' : 'DEFLATE', createFolders: false });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const output = await inspectIdmlArchiveSession(bytes, { fileId: 'linked-copy', fileName: 'linked.idml' });
  if (output.report.status !== 'parsed' || output.entries.size !== source.entries.size ||
      output.report.imageFrames.length !== source.report.imageFrames.length) throw new Error('LINKED_COPY_INVALID');
  for (const [path, entry] of source.entries) {
    if (!output.entries.get(path)?.buffer.equals(edits.get(path) ?? entry.buffer)) throw new Error('UNEXPECTED_ENTRY_CHANGE');
  }
  for (const [index, prior] of source.report.imageFrames.entries()) {
    const after = output.report.imageFrames[index];
    if (prior.frameId !== after.frameId || prior.spreadId !== after.spreadId ||
        after.linkedResourceUri !== (desired.get(prior.frameId) ?? prior.linkedResourceUri)) throw new Error('LINK_REVIEW_FAILED');
  }
  return { bytes, sha256: sha(bytes), images, changes: desired.size };
}
