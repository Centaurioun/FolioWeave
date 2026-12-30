import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import { inspectIdmlArchiveSession } from '../../packages/idml-core/src/index.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { ImageInstruction, type NativeImages } from '../../packages/native-bridge/src/issue-images.ts';
import { imageTargets, imagePlanState, plannedImageSource } from './issue-image-plan.ts';
import type { ProjectRepository } from './repository.ts';

export async function nativeImageSelection(repo: ProjectRepository, plan: VersionedIssuePlan, layoutId: string,
  bytes: Buffer, approved: readonly { frameRef: string; sourceSha256: string; fit: string }[]): Promise<NativeImages> {
  const rows = plan.plannedImages ?? [];
  const source = repo.getIdmlReport(layoutId);
  if (!source || !rows.length || rows.length !== approved.length || new Set(rows.map(r => r.frameRef)).size !== rows.length) {
    throw new Error('IMAGE_SELECTION_CHANGED');
  }
  const session = await inspectIdmlArchiveSession(bytes, { fileId: 'image-working-copy', fileName: 'working.idml' });
  const output = session.report;
  if (output.status !== 'parsed') throw new Error('IMAGE_OUTPUT_UNAVAILABLE');
  const targets = imageTargets(source);
  const frames = new Map([...imageTargets(output).values()].map(f => [f.frameId, f]));
  const design = session.entries.get('designmap.xml');
  if (!design) throw new Error('DESIGNMAP_REQUIRED');
  const roots = parseSafeXml<Array<{ Document?: Array<{ 'idPkg:Spread'?: unknown; ':@'?: Record<string,string> }> }>>(
    design.buffer, 'designmap.xml', { preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_' });
  const paths = roots.flatMap(root => root.Document ?? []).filter(n => n['idPkg:Spread'] !== undefined)
    .map(n => n[':@']?.['@_src']);
  const spreads = output.spreads.filter(s => s.spreadType === 'document-spread');
  if (!paths.length || paths.length !== spreads.length || new Set(paths).size !== paths.length) throw new Error('SPREAD_ORDER_UNKNOWN');
  const pages = paths.flatMap(path => {
    const spread = spreads.find(s => s.filePath === path);
    if (!spread) throw new Error('SPREAD_ORDER_UNKNOWN');
    return spread.pages;
  });
  const assets = new Map<string, Buffer>();
  let size = 0;
  const instructions = rows.map((row, i) => {
    const choice = approved[i];
    const item = imagePlanState(plan, source, row);
    const before = targets.get(row.frameRef);
    const frame = before && frames.get(before.frameId);
    if (row.frameRef !== choice.frameRef || row.sourceSha256 !== choice.sourceSha256 || row.fit !== choice.fit ||
        !item || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256 ||
        !before || !frame?.worldBounds || (!frame.linkedResourceUri && (!frame.emptyGraphicRectangle || !before.emptyGraphicRectangle)) || frame.parentGroupId ||
        frame.pageId !== before.pageId || frame.spreadId !== before.spreadId ||
        frame.linkedResourceUri !== before.linkedResourceUri ||
        JSON.stringify(before.worldBounds) !== JSON.stringify(frame.worldBounds)) throw new Error('IMAGE_TARGET_CHANGED');
    const pageIndex = pages.findIndex(p => p.pageId === frame.pageId);
    const p = pages[pageIndex]?.worldBounds;
    if (!p || pages.filter(v => v.pageId === frame.pageId).length !== 1) throw new Error('IMAGE_PAGE_UNKNOWN');
    const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
    if (!assets.has(file.sha256)) {
      const data = repo.getFileBuffer(file.fileId)!;
      size += data.length;
      if (size > 128 * 1024 * 1024) throw new Error('IMAGE_LIMIT');
      assets.set(file.sha256, Buffer.from(data));
    }
    const b = frame.worldBounds;
    const empty=frame.emptyGraphicRectangle===true && !frame.linkedResourceUri;
    const originalName=empty?'empty-frame':decodeURIComponent(frame.linkedResourceUri!.split('/').at(-1)!);
    if (!empty && !/\.(png|jpe?g)$/i.test(originalName)) throw new Error('UNSUPPORTED_IMAGE_TARGET');
    return ImageInstruction.parse({ ...(empty?{emptyGraphicRectangle:true}:{}),frameRef: row.frameRef, sha256: file.sha256,
      ext: file.mimeType === 'image/png' ? 'png' : 'jpg', fit: row.fit, pageIndex, originalName,
      rect: [b.top - p.top, b.left - p.left, b.bottom - p.top, b.right - p.left] });
  });
  return { instructions, assets };
}
