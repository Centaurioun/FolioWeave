import React from 'react';
import {
  IdmlInspectionReport,
  IdmlValidationFinding,
} from '../../packages/contracts/src/index.ts';
import { computeSpreadCoordinateEnvelope } from '../../packages/idml-core/src/structural-preview.ts';
import { DEFAULT_GEOMETRY_LAYERS, GeometryLayers } from './StructuralGeometryInspector.tsx';

export type StructuralSpread = IdmlInspectionReport['spreads'][number];
export type StructuralImage = IdmlInspectionReport['imageFrames'][number];
export type StructuralTextFrame = IdmlInspectionReport['textFrames'][number];

export interface StructuralSpreadCanvasProps {
  activeSpread: StructuralSpread;
  spreadImages: StructuralImage[];
  spreadFrames: StructuralTextFrame[];
  selectedFrameId: string | null;
  onSelectFrame: (frameId: string, storyId?: string | null) => void;
  layers?: GeometryLayers;
  findings?: IdmlValidationFinding[];
}

interface PlacedImageEntry {
  im: StructuralImage;
  bounds: NonNullable<StructuralImage['worldBounds']>;
}

interface PlacedFrameEntry {
  tf: StructuralTextFrame;
  resolution: NonNullable<StructuralTextFrame['geometry']>['geometryResolution'] | undefined;
  bounds: NonNullable<StructuralTextFrame['worldBounds']>;
}

interface CanvasScaleMetrics {
  scaleMetric: (value: number) => number;
  strokeBase: number;
  strokeThin: number;
  strokeSelected: number;
  dashPattern: string;
}

function isLayerVisibleForSpread(spreadType: string | undefined, showMaster: boolean): boolean {
  return spreadType !== 'master-spread' || showMaster;
}

function collectPlacedImages(spreadImages: StructuralImage[], layers: GeometryLayers): PlacedImageEntry[] {
  if (!layers.image || !layers.resolved) return [];
  return spreadImages
    .filter((im) => isLayerVisibleForSpread(im.spreadType, layers.master))
    .map((im) => ({
      im,
      bounds: im.geometry?.geometryResolution === 'resolved' ? im.worldBounds : null,
    }))
    .filter((entry): entry is PlacedImageEntry => Boolean(entry.bounds));
}

function resolveTextFrameBounds(
  tf: StructuralTextFrame,
  layers: GeometryLayers
): StructuralTextFrame['worldBounds'] | null {
  const resolution = tf.geometry?.geometryResolution;
  if (resolution === 'resolved' && layers.resolved) return tf.worldBounds;
  if (resolution === 'ambiguous' && layers.ambiguous && tf.geometry?.coordinateFrame === 'spread-world') {
    return tf.worldBounds;
  }
  return null;
}

function collectPlacedFrames(spreadFrames: StructuralTextFrame[], layers: GeometryLayers): PlacedFrameEntry[] {
  if (!layers.text) return [];
  return spreadFrames
    .filter((tf) => isLayerVisibleForSpread(tf.spreadType, layers.master))
    .map((tf) => ({
      tf,
      resolution: tf.geometry?.geometryResolution,
      bounds: resolveTextFrameBounds(tf, layers),
    }))
    .filter((entry): entry is PlacedFrameEntry => Boolean(entry.bounds));
}

function computeCanvasScaleMetrics(width: number, height: number): CanvasScaleMetrics {
  const visualScale = Math.max(0.45, Math.min(2.5, Math.max(width, height) / 1200));
  const scaleMetric = (value: number) => Math.round(value * visualScale * 100) / 100;
  return {
    scaleMetric,
    strokeBase: scaleMetric(2),
    strokeThin: scaleMetric(1.5),
    strokeSelected: scaleMetric(4),
    dashPattern: `${scaleMetric(5)} ${scaleMetric(5)}`,
  };
}

function renderSpreadPage(
  page: StructuralSpread['pages'][number],
  pIdx: number,
  metrics: CanvasScaleMetrics
): React.ReactElement {
  const b = page.worldBounds ?? page.geometricBounds ?? {
    top: 0,
    left: pIdx * 595.28,
    bottom: 841.89,
    right: (pIdx + 1) * 595.28,
  };
  const w = Math.max(1, b.right - b.left);
  const h = Math.max(1, b.bottom - b.top);
  return (
    <g key={page.pageId}>
      <rect
        x={b.left}
        y={b.top}
        width={w}
        height={h}
        fill="#FBF9F5"
        stroke="#A8A29E"
        strokeWidth={metrics.strokeBase}
      />
      <text
        x={b.left + metrics.scaleMetric(24)}
        y={b.bottom - metrics.scaleMetric(20)}
        fontSize={metrics.scaleMetric(18)}
        fontFamily="IBM Plex Mono, monospace"
        fill="#57534E"
      >
        Sayfa {page.name} ({page.pageId})
      </text>
    </g>
  );
}

function renderSpreadImageFrame(
  entry: PlacedImageEntry,
  layers: GeometryLayers,
  metrics: CanvasScaleMetrics
): React.ReactElement {
  const { im, bounds: b } = entry;
  const w = Math.max(1, b.right - b.left);
  const h = Math.max(1, b.bottom - b.top);
  const { scaleMetric } = metrics;
  const pageLabel = im.geometry?.pageAssignment?.candidatePageIds.join(', ') || im.pageName || 'unassigned';
  return (
    <g key={im.frameId}>
      <rect
        x={b.left}
        y={b.top}
        width={w}
        height={h}
        fill="#DBEAFE"
        fillOpacity={0.65}
        stroke="#1E3A8A"
        strokeWidth={metrics.strokeBase}
      />
      <line x1={b.left} y1={b.top} x2={b.right} y2={b.bottom} stroke="#93C5FD" strokeWidth={metrics.strokeThin} />
      <line x1={b.right} y1={b.top} x2={b.left} y2={b.bottom} stroke="#93C5FD" strokeWidth={metrics.strokeThin} />
      {layers.identity && (
        <text
          x={b.left + scaleMetric(14)}
          y={b.top + scaleMetric(28)}
          fontSize={scaleMetric(16)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#1E3A8A"
          fontWeight="600"
        >
          [Görsel Çerçevesi: {im.frameId}]
        </text>
      )}
      {layers.identity && (
        <text
          x={b.left + scaleMetric(14)}
          y={b.top + scaleMetric(50)}
          fontSize={scaleMetric(14)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#1E40AF"
        >
          {im.linkedResourceUri ?? 'Bağlı URI Yok'}
        </text>
      )}
      {layers.pages && (
        <text
          x={b.left + scaleMetric(14)}
          y={b.top + scaleMetric(70)}
          fontSize={scaleMetric(12)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#1E3A8A"
        >
          Page: {pageLabel}
        </text>
      )}
      {layers.findings && (
        <text
          x={b.left + scaleMetric(14)}
          y={b.top + scaleMetric(88)}
          fontSize={scaleMetric(12)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#B45309"
        >
          {im.geometry?.geometryResolution ?? 'unsupported'}
        </text>
      )}
    </g>
  );
}

function getTextFrameColors(
  tf: StructuralTextFrame,
  resolution: PlacedFrameEntry['resolution'],
  isSelected: boolean
): { strokeColor: string; fillColor: string } {
  const strokeColor = !tf.parentStoryResolved ? '#DC2626' : isSelected ? '#9A3412' : '#15803D';
  const fillColor =
    resolution === 'ambiguous'
      ? '#FEF3C7'
      : !tf.parentStoryResolved
      ? '#FEE2E2'
      : isSelected
      ? '#FFEDD5'
      : '#DCFCE7';
  return { strokeColor, fillColor };
}

function buildTextFrameLabels(
  tf: StructuralTextFrame,
  resolution: PlacedFrameEntry['resolution'],
  layers: GeometryLayers,
  frameFindings: IdmlValidationFinding[]
) {
  const pageText =
    tf.geometry?.pageAssignment?.status === 'resolved'
      ? `Page ${tf.pageId ?? tf.pageName ?? ''}`
      : `Candidates: ${tf.geometry?.pageAssignment?.candidatePageIds.join(', ') || 'none'}`;
  const ambiguousText = `Ambiguous: ${tf.geometry?.pageAssignment?.reason ?? 'reason unavailable'}`;
  const chainText = `Zincir: ${tf.previousFrameId ?? 'baş'} → ${tf.nextFrameId ?? 'son'}`;
  const frameLabelParts = [
    `TextFrame: ${tf.frameId}`,
    `ParentStory: "${tf.parentStoryId ?? 'n'}" ${tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}`,
    ...(layers.pages ? [pageText] : []),
    ...(layers.ambiguous && resolution === 'ambiguous' ? [ambiguousText] : []),
    ...frameFindings.map((finding) => `${finding.severity}: ${finding.code}`),
    ...(tf.previousFrameId || tf.nextFrameId ? [chainText] : []),
  ];
  return { pageText, ambiguousText, chainText, ariaLabel: frameLabelParts.join(' ') };
}

function renderSpreadTextFrame(
  entry: PlacedFrameEntry,
  selectedFrameId: string | null,
  onSelectFrame: (frameId: string, storyId?: string | null) => void,
  layers: GeometryLayers,
  findings: IdmlValidationFinding[],
  metrics: CanvasScaleMetrics
): React.ReactElement {
  const { tf, resolution, bounds: b } = entry;
  const w = Math.max(1, b.right - b.left);
  const h = Math.max(1, b.bottom - b.top);
  const isSelected = selectedFrameId === tf.frameId;
  const { strokeColor, fillColor } = getTextFrameColors(tf, resolution, isSelected);
  const frameFindings = layers.findings ? findings.filter((f) => f.targetId === tf.frameId) : [];
  const { pageText, ambiguousText, chainText, ariaLabel } = buildTextFrameLabels(tf, resolution, layers, frameFindings);
  const { scaleMetric } = metrics;

  return (
    <g
      key={tf.frameId}
      tabIndex={0}
      role="button"
      aria-pressed={isSelected}
      aria-label={ariaLabel}
      onClick={() => onSelectFrame(tf.frameId, tf.parentStoryId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          onSelectFrame(tf.frameId, tf.parentStoryId);
        }
      }}
      className="cursor-pointer focus:outline-none focus-visible:outline-2 focus-visible:outline-[#9A3412] focus-visible:outline-offset-2"
    >
      <rect
        x={b.left}
        y={b.top}
        width={w}
        height={h}
        fill={fillColor}
        fillOpacity={0.65}
        stroke={strokeColor}
        strokeWidth={isSelected ? metrics.strokeSelected : metrics.strokeBase}
      />
      {tf.columnCount === 2 && (
        <line
          x1={b.left + w / 2}
          y1={b.top}
          x2={b.left + w / 2}
          y2={b.bottom}
          stroke={strokeColor}
          strokeDasharray={metrics.dashPattern}
          strokeWidth={metrics.strokeThin}
        />
      )}
      {layers.identity && (
        <text
          x={b.left + scaleMetric(12)}
          y={b.top + scaleMetric(26)}
          fontSize={scaleMetric(16)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#1C1917"
          fontWeight="600"
        >
          TextFrame: {tf.frameId}{' '}
        </text>
      )}
      {layers.identity && (
        <text
          x={b.left + scaleMetric(12)}
          y={b.top + scaleMetric(48)}
          fontSize={scaleMetric(15)}
          fontFamily="IBM Plex Mono, monospace"
          fill={!tf.parentStoryResolved ? '#DC2626' : '#15803D'}
        >
          ParentStory: &quot;{tf.parentStoryId ?? 'n'}&quot;{' '}
          {tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}{' '}
        </text>
      )}
      {layers.pages && (
        <text
          x={b.left + scaleMetric(12)}
          y={b.top + scaleMetric(88)}
          fontSize={scaleMetric(12)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#57534E"
        >
          {pageText}{' '}
        </text>
      )}
      {layers.ambiguous && resolution === 'ambiguous' && (
        <text x={b.left + scaleMetric(12)} y={b.top + scaleMetric(106)} fontSize={scaleMetric(12)} fill="#92400E">
          {ambiguousText}{' '}
        </text>
      )}
      {frameFindings.map((finding) => (
        <text
          key={finding.findingId}
          x={b.left + scaleMetric(12)}
          y={b.bottom - scaleMetric(8)}
          fontSize={scaleMetric(11)}
          fill="#B45309"
        >
          {finding.severity}: {finding.code}{' '}
        </text>
      ))}
      {(tf.previousFrameId || tf.nextFrameId) && (
        <text
          x={b.left + scaleMetric(12)}
          y={b.top + scaleMetric(70)}
          fontSize={scaleMetric(13)}
          fontFamily="IBM Plex Mono, monospace"
          fill="#57534E"
        >
          {chainText}{' '}
        </text>
      )}
    </g>
  );
}

function renderSpreadCanvasFooter(
  layers: GeometryLayers,
  unavailableCount: number,
  spreadFindings: IdmlValidationFinding[]
): React.ReactElement | null {
  const hasFooterNotices =
    layers.raw || layers.resolved || layers.ambiguous || unavailableCount > 0 || spreadFindings.length > 0;
  if (!hasFooterNotices) return null;

  return (
    <footer
      aria-label="Yapısal şema koordinat ve bulgu özeti"
      className="mt-2 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 space-y-1 text-[11px] font-mono text-[#44403C]"
    >
      {(layers.raw || layers.resolved) && (
        <p aria-label="Coordinate evidence legend">
          {layers.raw ? 'Raw object coordinates are listed in inspector; no cross-frame transform inferred.' : ''}
          {layers.raw && layers.resolved ? ' · ' : ''}
          {layers.resolved ? 'Resolved overlays require resolved spread-world bounds.' : ''}
        </p>
      )}
      {layers.ambiguous && (
        <p aria-label="Ambiguous geometry notice" className="text-[#92400E]">
          Ambiguous raw-object bounds remain in inspector; no spread placement inferred.
        </p>
      )}
      {unavailableCount > 0 && (
        <p aria-label="Unavailable geometry notice" className="text-[#7C2D12]">
          Geometri kullanılamıyor: {unavailableCount} nesne forma üzerinde konumlandırılamadı; kimlik ve ham koordinatlar denetçide listelenir.
        </p>
      )}
      {spreadFindings.length > 0 && (
        <ul aria-label="Validation findings" className="space-y-0.5 text-[#B45309]">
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
    spreadImages.filter(
      (im) => isLayerVisibleForSpread(im.spreadType, layers.master) && (!im.worldBounds || im.geometry?.geometryResolution !== 'resolved')
    ).length +
    spreadFrames.filter(
      (tf) => isLayerVisibleForSpread(tf.spreadType, layers.master) && (!tf.worldBounds || tf.geometry?.geometryResolution !== 'resolved')
    ).length;

  const placedImages = collectPlacedImages(spreadImages, layers);
  const placedFrames = collectPlacedFrames(spreadFrames, layers);
  const envelope = computeSpreadCoordinateEnvelope({
    pages: activeSpread.pages,
    frames: [...placedImages.map(({ im }) => im), ...placedFrames.map(({ tf }) => tf)],
  });
  const metrics = computeCanvasScaleMetrics(envelope.width, envelope.height);
  const spreadFindings = layers.findings
    ? findings.filter(
        (finding) =>
          spreadFrames.some((frame) => frame.frameId === finding.targetId) ||
          spreadImages.some((frame) => frame.frameId === finding.targetId)
      )
    : [];

  return (
    <>
      <svg
        id="structural-spread-canvas"
        viewBox={envelope.viewBox}
        className="w-full h-auto bg-[#E2DDD3] border border-[#D6CEBE] rounded"
        role="group"
        aria-label={`Forma ${activeSpread.spreadId} yaklaşık yapısal IDML şeması`}
      >
        {activeSpread.pages.map((page, pIdx) => renderSpreadPage(page, pIdx, metrics))}
        {placedImages.map((entry) => renderSpreadImageFrame(entry, layers, metrics))}
        {placedFrames.map((entry) =>
          renderSpreadTextFrame(entry, selectedFrameId, onSelectFrame, layers, findings, metrics)
        )}
      </svg>
      {renderSpreadCanvasFooter(layers, unavailableCount, spreadFindings)}
    </>
  );
}
