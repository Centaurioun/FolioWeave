import React from 'react';
import {
  IdmlInspectionReport,
  IdmlValidationFinding,
} from '../../packages/contracts/src/index.ts';
import {
  computeSpreadCoordinateEnvelope,
  type IdmlCoordinateBounds,
  normalizeFiniteBounds,
  visibleSpreadFrameBounds,
} from '../../packages/idml-core/src/structural-preview.ts';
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

interface PlacedPageEntry {
  page: StructuralSpread['pages'][number];
  bounds: IdmlCoordinateBounds;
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

interface CanvasLabelSpec {
  key?: string;
  x: number;
  y: number;
  fontSize: number;
  fill: string;
  fontWeight?: string;
  monospace?: boolean;
  text: string;
}

interface TextFrameRenderContext {
  selectedFrameId: string | null;
  onSelectFrame: (frameId: string, storyId?: string | null) => void;
  layers: GeometryLayers;
  findings: IdmlValidationFinding[];
  metrics: CanvasScaleMetrics;
}

interface FooterNotice {
  key: string;
  ariaLabel: string;
  className?: string;
  text: string;
}

const MONO_FONT = 'IBM Plex Mono, monospace';
const ACTIVATION_KEYS = new Set(['Enter', ' ', 'Spacebar']);

function getBoundsSize(bounds: IdmlCoordinateBounds) {
  return {
    width: bounds.right - bounds.left,
    height: bounds.bottom - bounds.top,
  };
}

function isLayerVisibleForSpread(spreadType: string | undefined, showMaster: boolean): boolean {
  return spreadType !== 'master-spread' || showMaster;
}

function countUnavailableItems(items: ReadonlyArray<StructuralTextFrame | StructuralImage>, showMaster: boolean): number {
  return items.filter((item) => {
    if (item.isVisible === false || !isLayerVisibleForSpread(item.spreadType, showMaster)) return false;
    if (!item.geometry || !visibleSpreadFrameBounds(item)) return true;
    return 'linkedResourceUri' in item && item.geometry.geometryResolution !== 'resolved';
  }).length;
}

function collectSpreadPages(pages: StructuralSpread['pages']) {
  const placedPages: PlacedPageEntry[] = [];
  const missingPages: StructuralSpread['pages'] = [];
  for (const page of pages) {
    const spreadBounds = page.coordinateFrame === 'spread-world' ? page.geometricBounds : null;
    const bounds = normalizeFiniteBounds(page.worldBounds ?? spreadBounds);
    if (bounds) placedPages.push({ page, bounds });
    else missingPages.push(page);
  }
  return { placedPages, missingPages };
}

function collectPlacedImages(spreadImages: StructuralImage[], layers: GeometryLayers): PlacedImageEntry[] {
  if (!layers.image || !layers.resolved) return [];
  return spreadImages
    .filter((im) => isLayerVisibleForSpread(im.spreadType, layers.master))
    .map((im) => ({
      im,
      bounds: im.geometry?.geometryResolution === 'resolved' ? visibleSpreadFrameBounds(im) : null,
    }))
    .filter((entry): entry is PlacedImageEntry => Boolean(entry.bounds));
}

function resolveTextFrameBounds(
  tf: StructuralTextFrame,
  layers: GeometryLayers
): StructuralTextFrame['worldBounds'] | null {
  const resolution = tf.geometry?.geometryResolution;
  if (resolution === 'resolved' && layers.resolved) return visibleSpreadFrameBounds(tf);
  if (resolution === 'ambiguous' && layers.ambiguous) return visibleSpreadFrameBounds(tf);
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

function renderCanvasLabel(spec: CanvasLabelSpec): React.ReactElement {
  return (
    <text
      key={spec.key}
      x={spec.x}
      y={spec.y}
      fontSize={spec.fontSize}
      fontFamily={spec.monospace === false ? undefined : MONO_FONT}
      fill={spec.fill}
      fontWeight={spec.fontWeight}
    >
      {spec.text}
    </text>
  );
}

function renderSpreadPage(
  { page, bounds: b }: PlacedPageEntry,
  metrics: CanvasScaleMetrics
): React.ReactElement {
  const { width, height } = getBoundsSize(b);
  return (
    <g key={page.pageId}>
      <rect
        x={b.left}
        y={b.top}
        width={width}
        height={height}
        fill="#FBF9F5"
        stroke="#A8A29E"
        strokeWidth={metrics.strokeBase}
      />
      {renderCanvasLabel({
        x: b.left + metrics.scaleMetric(24),
        y: b.bottom - metrics.scaleMetric(20),
        fontSize: metrics.scaleMetric(18),
        fill: '#57534E',
        text: `Sayfa ${page.name} (${page.pageId})`,
      })}
    </g>
  );
}

function formatImagePageLabel(im: StructuralImage): string {
  const candidates = im.geometry?.pageAssignment?.candidatePageIds.join(', ');
  if (candidates) return candidates;
  return im.pageName ?? 'unassigned';
}

function buildImageFrameLabels(
  entry: PlacedImageEntry,
  layers: GeometryLayers,
  metrics: CanvasScaleMetrics
): CanvasLabelSpec[] {
  const { im, bounds: b } = entry;
  const x = b.left + metrics.scaleMetric(14);
  const specs: CanvasLabelSpec[] = [];
  if (layers.identity) {
    specs.push(
      {
        key: 'id',
        x,
        y: b.top + metrics.scaleMetric(28),
        fontSize: metrics.scaleMetric(16),
        fill: '#1E3A8A',
        fontWeight: '600',
        text: `[Görsel Çerçevesi: ${im.frameId}]`,
      },
      {
        key: 'uri',
        x,
        y: b.top + metrics.scaleMetric(50),
        fontSize: metrics.scaleMetric(14),
        fill: '#1E40AF',
        text: im.linkedResourceUri ?? 'Bağlı URI Yok',
      }
    );
  }
  if (layers.pages) {
    specs.push({
      key: 'page',
      x,
      y: b.top + metrics.scaleMetric(70),
      fontSize: metrics.scaleMetric(12),
      fill: '#1E3A8A',
      text: `Page: ${formatImagePageLabel(im)}`,
    });
  }
  if (layers.findings) {
    specs.push({
      key: 'res',
      x,
      y: b.top + metrics.scaleMetric(88),
      fontSize: metrics.scaleMetric(12),
      fill: '#B45309',
      text: im.geometry?.geometryResolution ?? 'unsupported',
    });
  }
  return specs;
}

function renderSpreadImageFrame(
  entry: PlacedImageEntry,
  layers: GeometryLayers,
  metrics: CanvasScaleMetrics
): React.ReactElement {
  const { im, bounds: b } = entry;
  const { width, height } = getBoundsSize(b);
  return (
    <g key={im.frameId}>
      <rect
        x={b.left}
        y={b.top}
        width={width}
        height={height}
        fill="#DBEAFE"
        fillOpacity={0.65}
        stroke="#1E3A8A"
        strokeWidth={metrics.strokeBase}
      />
      <line x1={b.left} y1={b.top} x2={b.right} y2={b.bottom} stroke="#93C5FD" strokeWidth={metrics.strokeThin} />
      <line x1={b.right} y1={b.top} x2={b.left} y2={b.bottom} stroke="#93C5FD" strokeWidth={metrics.strokeThin} />
      {buildImageFrameLabels(entry, layers, metrics).map(renderCanvasLabel)}
    </g>
  );
}

function getTextFrameStroke(tf: StructuralTextFrame, isSelected: boolean): string {
  if (!tf.parentStoryResolved) return '#DC2626';
  return isSelected ? '#9A3412' : '#15803D';
}

function getTextFrameFill(
  tf: StructuralTextFrame,
  resolution: PlacedFrameEntry['resolution'],
  isSelected: boolean
): string {
  if (resolution === 'ambiguous') return '#FEF3C7';
  if (!tf.parentStoryResolved) return '#FEE2E2';
  return isSelected ? '#FFEDD5' : '#DCFCE7';
}

function formatTextFramePageLabel(tf: StructuralTextFrame): string {
  if (tf.geometry?.pageAssignment?.status === 'resolved') {
    const pageRef = tf.pageId ?? tf.pageName ?? '';
    return `Page ${pageRef}`;
  }
  const candidates = tf.geometry?.pageAssignment?.candidatePageIds.join(', ') || 'none';
  return `Candidates: ${candidates}`;
}

function formatStoryLabel(tf: StructuralTextFrame): string {
  const storyId = tf.parentStoryId ?? 'n';
  const status = tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)';
  return `ParentStory: "${storyId}" ${status}`;
}

function formatChainLabel(tf: StructuralTextFrame): string | null {
  if (!tf.previousFrameId && !tf.nextFrameId) return null;
  return `Zincir: ${tf.previousFrameId ?? 'baş'} → ${tf.nextFrameId ?? 'son'}`;
}

function formatAmbiguousLabel(
  tf: StructuralTextFrame,
  resolution: PlacedFrameEntry['resolution'],
  showAmbiguous: boolean
): string | null {
  if (!showAmbiguous || resolution !== 'ambiguous') return null;
  return `Ambiguous: ${tf.geometry?.pageAssignment?.reason ?? 'reason unavailable'}`;
}

interface TextFrameLabels {
  storyText: string;
  pageText: string | null;
  ambiguousText: string | null;
  chainText: string | null;
  ariaLabel: string;
}

function buildTextFrameLabels(
  entry: PlacedFrameEntry,
  layers: GeometryLayers,
  frameFindings: IdmlValidationFinding[]
): TextFrameLabels {
  const { tf, resolution } = entry;
  const storyText = formatStoryLabel(tf);
  const pageText = layers.pages ? formatTextFramePageLabel(tf) : null;
  const ambiguousText = formatAmbiguousLabel(tf, resolution, layers.ambiguous);
  const chainText = formatChainLabel(tf);
  const findingTexts = frameFindings.map((finding) => `${finding.severity}: ${finding.code}`);
  const ariaParts = [
    `TextFrame: ${tf.frameId}`,
    storyText,
    pageText,
    ambiguousText,
    ...findingTexts,
    chainText,
  ].filter((part): part is string => Boolean(part));
  return { storyText, pageText, ambiguousText, chainText, ariaLabel: ariaParts.join(' ') };
}

function buildFindingLabelSpecs(
  bounds: PlacedFrameEntry['bounds'],
  frameFindings: IdmlValidationFinding[],
  scaleMetric: CanvasScaleMetrics['scaleMetric']
): CanvasLabelSpec[] {
  const x = bounds.left + scaleMetric(12);
  const y = bounds.bottom - scaleMetric(8);
  const fontSize = scaleMetric(11);
  return frameFindings.map((finding) => ({
    key: finding.findingId,
    x,
    y,
    fontSize,
    fill: '#B45309',
    monospace: false,
    text: `${finding.severity}: ${finding.code} `,
  }));
}

function buildTextFrameLabelSpecs(
  entry: PlacedFrameEntry,
  labels: TextFrameLabels,
  ctx: TextFrameRenderContext
): CanvasLabelSpec[] {
  const { tf, bounds: b } = entry;
  const { scaleMetric } = ctx.metrics;
  const x = b.left + scaleMetric(12);
  const specs: CanvasLabelSpec[] = [];
  if (ctx.layers.identity) {
    specs.push(
      { key: 'id', x, y: b.top + scaleMetric(26), fontSize: scaleMetric(16), fill: '#1C1917', fontWeight: '600', text: `TextFrame: ${tf.frameId} ` },
      { key: 'story', x, y: b.top + scaleMetric(48), fontSize: scaleMetric(15), fill: tf.parentStoryResolved ? '#15803D' : '#DC2626', text: `${labels.storyText} ` }
    );
  }
  if (labels.pageText) {
    specs.push({ key: 'page', x, y: b.top + scaleMetric(88), fontSize: scaleMetric(12), fill: '#57534E', text: `${labels.pageText} ` });
  }
  if (labels.ambiguousText) {
    specs.push({ key: 'ambiguous', x, y: b.top + scaleMetric(106), fontSize: scaleMetric(12), fill: '#92400E', monospace: false, text: `${labels.ambiguousText} ` });
  }
  if (labels.chainText) {
    specs.push({ key: 'chain', x, y: b.top + scaleMetric(70), fontSize: scaleMetric(13), fill: '#57534E', text: `${labels.chainText} ` });
  }
  return specs;
}

function createFrameKeyDownHandler(
  tf: StructuralTextFrame,
  onSelectFrame: (frameId: string, storyId?: string | null) => void
) {
  return (event: React.KeyboardEvent<SVGGElement>) => {
    if (!ACTIVATION_KEYS.has(event.key)) return;
    event.preventDefault();
    onSelectFrame(tf.frameId, tf.parentStoryId);
  };
}

function renderSpreadTextFrame(entry: PlacedFrameEntry, ctx: TextFrameRenderContext): React.ReactElement {
  const { tf, resolution, bounds: b } = entry;
  const { width, height } = getBoundsSize(b);
  const isSelected = ctx.selectedFrameId === tf.frameId;
  const strokeColor = getTextFrameStroke(tf, isSelected);
  const fillColor = getTextFrameFill(tf, resolution, isSelected);
  const frameFindings = ctx.layers.findings ? ctx.findings.filter((f) => f.targetId === tf.frameId) : [];
  const labels = buildTextFrameLabels(entry, ctx.layers, frameFindings);
  const labelSpecs = [
    ...buildTextFrameLabelSpecs(entry, labels, ctx),
    ...buildFindingLabelSpecs(b, frameFindings, ctx.metrics.scaleMetric),
  ];

  return (
    <g
      key={tf.frameId}
      tabIndex={0}
      role="button"
      aria-pressed={isSelected}
      aria-label={labels.ariaLabel}
      onClick={() => ctx.onSelectFrame(tf.frameId, tf.parentStoryId)}
      onKeyDown={createFrameKeyDownHandler(tf, ctx.onSelectFrame)}
      className="cursor-pointer focus:outline-none focus-visible:outline-2 focus-visible:outline-[#9A3412] focus-visible:outline-offset-2"
    >
      <rect
        x={b.left}
        y={b.top}
        width={width}
        height={height}
        fill={fillColor}
        fillOpacity={0.65}
        stroke={strokeColor}
        strokeWidth={isSelected ? ctx.metrics.strokeSelected : ctx.metrics.strokeBase}
      />
      {tf.columnCount === 2 && (
        <line
          x1={b.left + width / 2}
          y1={b.top}
          x2={b.left + width / 2}
          y2={b.bottom}
          stroke={strokeColor}
          strokeDasharray={ctx.metrics.dashPattern}
          strokeWidth={ctx.metrics.strokeThin}
        />
      )}
      {labelSpecs.map(renderCanvasLabel)}
    </g>
  );
}

function buildCoordinateLegendText(layers: GeometryLayers): string | null {
  const parts: string[] = [];
  if (layers.raw) parts.push('Raw object coordinates are listed in inspector; no cross-frame transform inferred.');
  if (layers.resolved) parts.push('Resolved overlays require resolved spread-world bounds.');
  return parts.length > 0 ? parts.join(' · ') : null;
}

function buildFooterNotices(layers: GeometryLayers, unavailableCount: number): FooterNotice[] {
  const notices: FooterNotice[] = [];
  const legend = buildCoordinateLegendText(layers);
  if (legend) notices.push({ key: 'legend', ariaLabel: 'Coordinate evidence legend', text: legend });
  if (layers.ambiguous) {
    notices.push({
      key: 'ambiguous',
      ariaLabel: 'Ambiguous geometry notice',
      className: 'text-[#92400E]',
      text: 'Ambiguous raw-object bounds remain in inspector; no spread placement inferred.',
    });
  }
  if (unavailableCount > 0) {
    notices.push({
      key: 'unavailable',
      ariaLabel: 'Unavailable geometry notice',
      className: 'text-[#7C2D12]',
      text: `Geometri kullanılamıyor: ${unavailableCount} nesne forma üzerinde konumlandırılamadı; kimlik ve ham koordinatlar denetçide listelenir.`,
    });
  }
  return notices;
}

function formatFindingTarget(finding: IdmlValidationFinding): string {
  return finding.targetId ?? finding.filePath ?? '';
}

function renderSpreadCanvasFooter(
  layers: GeometryLayers,
  unavailableCount: number,
  spreadFindings: IdmlValidationFinding[],
  missingPages: StructuralSpread['pages']
): React.ReactElement | null {
  const notices = buildFooterNotices(layers, unavailableCount);
  for (const page of missingPages) {
    notices.push({
      key: `page-${page.pageId}`,
      ariaLabel: `Sayfa ${page.name} konum bilgisi`,
      className: 'text-[#7C2D12]',
      text: `Sayfa ${page.name} (${page.pageId}) forma üzerindeki sınırları belirlenemediği için çizilemedi.`,
    });
  }
  if (notices.length === 0 && spreadFindings.length === 0) return null;

  return (
    <footer
      aria-label="Yapısal şema koordinat ve bulgu özeti"
      className="mt-2 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-2 space-y-1 text-[11px] font-mono text-[#44403C]"
    >
      {notices.map((notice) => (
        <p key={notice.key} aria-label={notice.ariaLabel} className={notice.className}>
          {notice.text}
        </p>
      ))}
      {spreadFindings.length > 0 && (
        <ul aria-label="Validation findings" className="space-y-0.5 text-[#B45309]">
          {spreadFindings.map((finding) => (
            <li key={finding.findingId} aria-label="Validation finding">
              Finding {finding.severity}: {finding.code} · {formatFindingTarget(finding)}
            </li>
          ))}
        </ul>
      )}
    </footer>
  );
}

function collectSpreadFindings(
  findings: IdmlValidationFinding[],
  frameIds: ReadonlySet<string>,
  showFindings: boolean
): IdmlValidationFinding[] {
  if (!showFindings) return [];
  return findings.filter((finding) => Boolean(finding.targetId && frameIds.has(finding.targetId)));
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
    countUnavailableItems(spreadImages, layers.master) + countUnavailableItems(spreadFrames, layers.master);
  const { placedPages, missingPages } = collectSpreadPages(activeSpread.pages);
  const placedImages = collectPlacedImages(spreadImages, layers);
  const placedFrames = collectPlacedFrames(spreadFrames, layers);
  const envelope = computeSpreadCoordinateEnvelope({
    pages: placedPages.map(({ bounds }) => ({ worldBounds: bounds })),
    frames: [...placedImages, ...placedFrames].map(({ bounds }) => ({ worldBounds: bounds })),
  });
  const metrics = computeCanvasScaleMetrics(envelope.width, envelope.height);
  const frameIds = new Set([
    ...spreadFrames.map((frame) => frame.frameId),
    ...spreadImages.map((image) => image.frameId),
  ]);
  const spreadFindings = collectSpreadFindings(findings, frameIds, layers.findings);
  const textFrameContext: TextFrameRenderContext = {
    selectedFrameId,
    onSelectFrame,
    layers,
    findings,
    metrics,
  };

  return (
    <>
      <svg
        id="structural-spread-canvas"
        viewBox={envelope.viewBox}
        className="w-full h-auto bg-[#E2DDD3] border border-[#D6CEBE] rounded"
        role="group"
        aria-label={`Forma ${activeSpread.spreadId} yaklaşık yapısal IDML şeması`}
      >
        {placedPages.map((entry) => renderSpreadPage(entry, metrics))}
        {placedImages.map((entry) => renderSpreadImageFrame(entry, layers, metrics))}
        {placedFrames.map((entry) => renderSpreadTextFrame(entry, textFrameContext))}
      </svg>
      {renderSpreadCanvasFooter(layers, unavailableCount, spreadFindings, missingPages)}
    </>
  );
}
