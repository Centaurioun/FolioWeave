import React from 'react';
import type {
  IdmlInspectionReport,
  IdmlValidationFinding,
} from '../../packages/contracts/src/index.ts';
import {
  buildIdmlSpreadPreview,
  type IdmlStructuralPreviewItem,
  type IdmlStructuralPreviewPage,
} from '../../packages/idml-core/src/structural-preview.ts';
import { DEFAULT_GEOMETRY_LAYERS, type GeometryLayers } from './StructuralGeometryInspector.tsx';

type StructuralSpread = IdmlInspectionReport['spreads'][number];
type StructuralImage = IdmlInspectionReport['imageFrames'][number];
type StructuralTextFrame = IdmlInspectionReport['textFrames'][number];

export interface StructuralSpreadCanvasProps {
  activeSpread: StructuralSpread;
  spreadImages: StructuralImage[];
  spreadFrames: StructuralTextFrame[];
  selectedFrameId: string | null;
  onSelectFrame: (frameId: string, storyId?: string | null) => void;
  layers?: GeometryLayers;
  findings?: IdmlValidationFinding[];
}

function formatPercent(value: number): string {
  return `${Number(value.toFixed(4))}%`;
}

function isMasterAllowed(spreadType: string | undefined, includeMaster: boolean): boolean {
  return spreadType !== 'master-spread' || includeMaster;
}

function isGeometryUnavailable(
  item: Pick<StructuralImage, 'spreadType' | 'worldBounds' | 'geometry'>,
  includeMaster: boolean
): boolean {
  if (!isMasterAllowed(item.spreadType, includeMaster)) {
    return false;
  }
  if (!item.worldBounds) {
    return true;
  }
  return item.geometry?.geometryResolution !== 'resolved';
}

function selectEligibleImages(
  spreadImages: StructuralImage[],
  layers: GeometryLayers
): StructuralImage[] {
  if (!layers.image || !layers.resolved) {
    return [];
  }
  return spreadImages.filter((im) => {
    if (!isMasterAllowed(im.spreadType, layers.master)) {
      return false;
    }
    return im.geometry?.geometryResolution === 'resolved';
  });
}

function selectEligibleFrames(
  spreadFrames: StructuralTextFrame[],
  layers: GeometryLayers
): StructuralTextFrame[] {
  if (!layers.text) {
    return [];
  }
  return spreadFrames.filter((tf) => isMasterAllowed(tf.spreadType, layers.master));
}

function compareReadingOrder(a: IdmlStructuralPreviewItem, b: IdmlStructuralPreviewItem): number {
  const rowDelta = Math.round(a.y / 5) - Math.round(b.y / 5);
  if (rowDelta !== 0) {
    return rowDelta;
  }
  const colDelta = a.x - b.x;
  if (colDelta !== 0) {
    return colDelta;
  }
  return a.id.localeCompare(b.id);
}

function buildTextZIndexMap(textItems: IdmlStructuralPreviewItem[]): Map<string, number> {
  // Assign z-index inversely to frame area so smaller nested text frames stay clickable above larger frames.
  const zIndexById = new Map<string, number>();
  const sortedByAreaDesc = [...textItems].sort((a, b) => {
    const areaDelta = b.width * b.height - a.width * a.height;
    return areaDelta !== 0 ? areaDelta : a.id.localeCompare(b.id);
  });
  sortedByAreaDesc.forEach((item, index) => {
    zIndexById.set(item.id, 20 + index);
  });
  return zIndexById;
}

function selectSpreadFindings(
  findings: IdmlValidationFinding[],
  spreadFrames: StructuralTextFrame[],
  spreadImages: StructuralImage[],
  showFindings: boolean
): IdmlValidationFinding[] {
  if (!showFindings) {
    return [];
  }
  const targetIds = new Set<string>([
    ...spreadFrames.map((frame) => frame.frameId),
    ...spreadImages.map((frame) => frame.frameId),
  ]);
  return findings.filter((finding) => Boolean(finding.targetId && targetIds.has(finding.targetId)));
}

function resolveFrameToneClass(
  resolution: string | undefined,
  parentStoryResolved: boolean,
  isSelected: boolean
): string {
  if (resolution === 'ambiguous') {
    return 'bg-[#FEF3C7]/80 border-[#92400E] border-dashed';
  }
  if (!parentStoryResolved) {
    return 'bg-[#FEE2E2]/80 border-[#DC2626]';
  }
  if (isSelected) {
    return 'bg-[#FFEDD5]/85 border-[#9A3412] border-2';
  }
  return 'bg-[#DCFCE7]/75 border-[#15803D]';
}

function formatFramePageLabel(tf: StructuralTextFrame): string {
  if (tf.geometry?.pageAssignment?.status === 'resolved') {
    return `Page ${tf.pageId ?? tf.pageName ?? ''}`.trim();
  }
  const candidates = tf.geometry?.pageAssignment?.candidatePageIds.join(', ') || 'none';
  return `Candidates: ${candidates}`;
}

function formatFrameChainLabel(tf: StructuralTextFrame): string | null {
  if (!tf.previousFrameId && !tf.nextFrameId) {
    return null;
  }
  return `Zincir: ${tf.previousFrameId ?? 'baş'} → ${tf.nextFrameId ?? 'son'}`;
}

function buildFrameAriaLabel(params: {
  tf: StructuralTextFrame;
  layers: GeometryLayers;
  pageLabel: string;
  chainLabel: string | null;
  ambiguousLabel: string | null;
  frameFindings: IdmlValidationFinding[];
}): string {
  const { tf, layers, pageLabel, chainLabel, ambiguousLabel, frameFindings } = params;
  const fallbackPage = tf.pageName ? `Sayfa ${tf.pageName}` : null;
  const parts = [
    `TextFrame: ${tf.frameId}`,
    `ParentStory: "${tf.parentStoryId ?? 'n'}" ${tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}`,
    chainLabel,
    layers.pages ? pageLabel : fallbackPage,
    ambiguousLabel,
    ...frameFindings.map((finding) => `${finding.severity}: ${finding.code}`),
  ].filter(Boolean);
  return parts.join(' ');
}

function StructuralPageBox({ page }: { page: IdmlStructuralPreviewPage }) {
  return (
    <div
      data-structural-page={page.pageId}
      className="pointer-events-none absolute bg-[#FBF9F5] border border-[#A8A29E] overflow-hidden"
      style={{
        left: formatPercent(page.x),
        top: formatPercent(page.y),
        width: formatPercent(page.width),
        height: formatPercent(page.height),
        zIndex: 1,
      }}
    >
      <span className="absolute bottom-1 left-1.5 font-mono text-[10px] sm:text-xs text-[#57534E] leading-tight">
        Sayfa {page.name} ({page.pageId})
      </span>
    </div>
  );
}

function StructuralImageBox({
  item,
  image,
  layers,
}: {
  item: IdmlStructuralPreviewItem;
  image: StructuralImage;
  layers: GeometryLayers;
}) {
  const candidatePages = image.geometry?.pageAssignment?.candidatePageIds.join(', ');
  const fallbackPage = image.pageName || 'unassigned';
  const pageText = candidatePages || fallbackPage;
  return (
    <div
      data-structural-image={image.frameId}
      className="pointer-events-none absolute overflow-hidden border border-[#1E3A8A] bg-[#DBEAFE]/65 p-1 font-mono text-[10px] leading-tight text-[#1E3A8A]"
      style={{
        left: formatPercent(item.x),
        top: formatPercent(item.y),
        width: formatPercent(item.width),
        height: formatPercent(item.height),
        zIndex: 10,
      }}
    >
      {layers.identity && (
        <div className="font-semibold truncate">
          [Görsel Çerçevesi: {image.frameId}]
        </div>
      )}
      {layers.identity && (
        <div className="text-[#1E40AF] truncate">
          {image.linkedResourceUri ?? 'Bağlı URI Yok'}
        </div>
      )}
      {layers.pages && <div className="truncate">Page: {pageText}</div>}
      {layers.findings && (
        <div className="text-[#92400E] truncate">
          {image.geometry?.geometryResolution ?? 'unsupported'}
        </div>
      )}
    </div>
  );
}

function StructuralTextFrameButton({
  item,
  frame,
  isSelected,
  zIndex,
  layers,
  findings,
  onSelectFrame,
}: {
  item: IdmlStructuralPreviewItem;
  frame: StructuralTextFrame;
  isSelected: boolean;
  zIndex: number;
  layers: GeometryLayers;
  findings: IdmlValidationFinding[];
  onSelectFrame: (frameId: string, storyId?: string | null) => void;
}) {
  const resolution = frame.geometry?.geometryResolution;
  const frameFindings = layers.findings
    ? findings.filter((finding) => finding.targetId === frame.frameId)
    : [];
  const frameToneClass = resolveFrameToneClass(resolution, frame.parentStoryResolved, isSelected);
  const pageLabel = formatFramePageLabel(frame);
  const chainLabel = formatFrameChainLabel(frame);
  const isAmbiguousVisible = layers.ambiguous && resolution === 'ambiguous';
  const ambiguousLabel = isAmbiguousVisible
    ? `Ambiguous: ${frame.geometry?.pageAssignment?.reason ?? 'reason unavailable'}`
    : null;
  const ariaLabel = buildFrameAriaLabel({
    tf: frame,
    layers,
    pageLabel,
    chainLabel,
    ambiguousLabel,
    frameFindings,
  });

  return (
    <button
      type="button"
      data-structural-frame={frame.frameId}
      aria-pressed={isSelected}
      aria-label={ariaLabel}
      onClick={() => onSelectFrame(frame.frameId, frame.parentStoryId)}
      className={`absolute flex flex-col items-start justify-start overflow-hidden border p-1 text-left font-mono text-[10px] sm:text-[11px] leading-tight cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] focus-visible:ring-offset-1 ${frameToneClass}`}
      style={{
        left: formatPercent(item.x),
        top: formatPercent(item.y),
        width: formatPercent(item.width),
        height: formatPercent(item.height),
        zIndex,
      }}
    >
      {frame.columnCount === 2 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-1/2 border-l border-dashed border-current opacity-50"
        />
      )}
      {layers.identity && (
        <span className="block w-full font-semibold text-[#1C1917] truncate">
          TextFrame: {frame.frameId}{' '}
        </span>
      )}
      {layers.identity && (
        <span
          className={`block w-full truncate ${
            !frame.parentStoryResolved ? 'text-[#991B1B]' : 'text-[#166534]'
          }`}
        >
          ParentStory: &quot;{frame.parentStoryId ?? 'n'}&quot;{' '}
          {frame.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}{' '}
        </span>
      )}
      {chainLabel && (
        <span className="block w-full text-[#57534E] truncate">{chainLabel} </span>
      )}
      {layers.pages && (
        <span className="block w-full text-[#57534E] truncate">{pageLabel} </span>
      )}
      {ambiguousLabel && (
        <span className="block w-full text-[#92400E] truncate">{ambiguousLabel} </span>
      )}
      {frameFindings.map((finding) => (
        <span key={finding.findingId} className="block w-full text-[#92400E] truncate">
          {finding.severity}: {finding.code}{' '}
        </span>
      ))}
    </button>
  );
}

function hasFooterNotices(
  showCoordinateLegend: boolean,
  showAmbiguous: boolean,
  unavailableCount: number,
  findingsCount: number
): boolean {
  if (showCoordinateLegend || showAmbiguous) {
    return true;
  }
  return unavailableCount > 0 || findingsCount > 0;
}

function StructuralCanvasFooter({
  layers,
  unavailableCount,
  spreadFindings,
}: {
  layers: GeometryLayers;
  unavailableCount: number;
  spreadFindings: IdmlValidationFinding[];
}) {
  const showCoordinateLegend = layers.raw || layers.resolved;
  if (!hasFooterNotices(showCoordinateLegend, layers.ambiguous, unavailableCount, spreadFindings.length)) {
    return null;
  }

  return (
    <footer
      aria-label="Yapısal koordinat açıklamaları ve bulgular"
      className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 space-y-1 text-[11px] font-mono leading-relaxed"
    >
      {showCoordinateLegend && (
        <div aria-label="Coordinate evidence legend" className="text-[#44403C]">
          {layers.raw
            ? 'Raw object coordinates are listed in inspector; no cross-frame transform inferred.'
            : ''}
          {layers.raw && layers.resolved ? ' · ' : ''}
          {layers.resolved ? 'Resolved overlays require resolved spread-world bounds.' : ''}
        </div>
      )}
      {layers.ambiguous && (
        <div aria-label="Ambiguous geometry notice" className="text-[#92400E]">
          Ambiguous raw-object bounds remain in inspector; no spread placement inferred.
        </div>
      )}
      {unavailableCount > 0 && (
        <div aria-label="Unavailable geometry notice" className="text-[#7C2D12]">
          Geometri kullanılamıyor: {unavailableCount} nesne forma üzerinde konumlandırılamadı; kimlik ve ham koordinatlar denetçide listelenir.
        </div>
      )}
      {spreadFindings.length > 0 && (
        <ul aria-label="Validation findings" className="space-y-0.5 text-[#92400E]">
          {spreadFindings.map((finding) => (
            <li key={finding.findingId} aria-label="Validation finding">
              Finding {finding.severity}: {finding.code} · {finding.targetId ?? finding.filePath ?? ''}
            </li>
          ))}
        </ul>
      )}
    </footer>
  );
}

export function StructuralSpreadCanvas({
  activeSpread,
  spreadImages,
  spreadFrames,
  selectedFrameId,
  onSelectFrame,
  layers = DEFAULT_GEOMETRY_LAYERS,
  findings = [],
}: StructuralSpreadCanvasProps) {
  const unavailableCount =
    spreadImages.filter((im) => isGeometryUnavailable(im, layers.master)).length +
    spreadFrames.filter((tf) => isGeometryUnavailable(tf, layers.master)).length;

  const eligibleImages = selectEligibleImages(spreadImages, layers);
  const eligibleFrames = selectEligibleFrames(spreadFrames, layers);
  const preview = buildIdmlSpreadPreview(
    { spreads: [activeSpread], textFrames: eligibleFrames, imageFrames: eligibleImages },
    activeSpread.spreadId,
    {
      allowPagesWithoutFrames: true,
      requireSpreadWorldFrames: true,
      includeResolved: layers.resolved,
      includeAmbiguousSpreadWorld: layers.ambiguous,
    }
  );

  const imageById = new Map(eligibleImages.map((im) => [im.frameId, im]));
  const frameById = new Map(eligibleFrames.map((tf) => [tf.frameId, tf]));
  const imageItems = preview ? preview.items.filter((item) => item.kind === 'image') : [];
  const textItems = preview
    ? preview.items.filter((item) => item.kind === 'text').sort(compareReadingOrder)
    : [];
  const textZIndexById = buildTextZIndexMap(textItems);
  const spreadFindings = selectSpreadFindings(findings, spreadFrames, spreadImages, layers.findings);

  return (
    <div
      id="structural-spread-canvas"
      role="region"
      aria-label={`Forma ${activeSpread.spreadId} yaklaşık yapısal IDML şeması`}
      className="space-y-2.5"
    >
      {preview ? (
        <div
          className="relative mx-auto w-full bg-[#E2DDD3] border border-[#D6CEBE] rounded overflow-hidden"
          style={{ aspectRatio: String(preview.aspectRatio) }}
        >
          {preview.pages.map((page) => (
            <StructuralPageBox key={page.pageId} page={page} />
          ))}
          {imageItems.map((item) => {
            const image = imageById.get(item.id);
            return image ? (
              <StructuralImageBox key={image.frameId} item={item} image={image} layers={layers} />
            ) : null;
          })}
          {textItems.map((item) => {
            const frame = frameById.get(item.id);
            return frame ? (
              <StructuralTextFrameButton
                key={frame.frameId}
                item={item}
                frame={frame}
                isSelected={selectedFrameId === frame.frameId}
                zIndex={textZIndexById.get(item.id) ?? 20}
                layers={layers}
                findings={findings}
                onSelectFrame={onSelectFrame}
              />
            ) : null;
          })}
        </div>
      ) : (
        <div className="w-full bg-[#E2DDD3] border border-dashed border-[#D6CEBE] rounded p-6 text-center text-xs text-[#57534E]">
          Bu formadaki sayfalar ve çerçeveler için ölçülebilir spread koordinatı bulunamadı.
        </div>
      )}
      <StructuralCanvasFooter
        layers={layers}
        unavailableCount={unavailableCount}
        spreadFindings={spreadFindings}
      />
    </div>
  );
}
