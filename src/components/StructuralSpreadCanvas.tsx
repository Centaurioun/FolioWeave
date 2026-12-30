import React, { useEffect, useMemo, useState } from 'react';
import {
  IdmlInspectionReport,
  IdmlValidationFinding,
} from '../../packages/contracts/src/index.ts';
import {
  computeSpreadWorldEnvelope,
  computeZoomedViewBox,
  SPREAD_CANVAS_MAX_ZOOM,
  SPREAD_CANVAS_MIN_ZOOM,
  SPREAD_CANVAS_ZOOM_STEP,
} from '../../packages/idml-core/src/structural-preview.ts';
import { DEFAULT_GEOMETRY_LAYERS, GeometryLayers } from './StructuralGeometryInspector.tsx';

type StructuralSpread = IdmlInspectionReport['spreads'][number];
type StructuralImage = IdmlInspectionReport['imageFrames'][number];
type StructuralTextFrame = IdmlInspectionReport['textFrames'][number];

export function handleStructuralFrameKeyDown(
  event: { key: string; preventDefault: () => void },
  onSelect: () => void
): boolean {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    onSelect();
    return true;
  }
  return false;
}

export function StructuralSpreadCanvas({
  activeSpread,
  spreadImages,
  spreadFrames,
  selectedFrameId,
  onSelectFrame,
  layers = DEFAULT_GEOMETRY_LAYERS,
  findings = [],
}: {
  activeSpread: StructuralSpread;
  spreadImages: StructuralImage[];
  spreadFrames: StructuralTextFrame[];
  selectedFrameId: string | null;
  onSelectFrame: (frameId: string, storyId?: string | null) => void;
  layers?: GeometryLayers;
  findings?: IdmlValidationFinding[];
}) {
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    setZoom(1);
  }, [activeSpread.spreadId]);

  const visibleImages = spreadImages.filter((im) => im.spreadType !== 'master-spread' || layers.master);
  const visibleFrames = spreadFrames.filter((tf) => tf.spreadType !== 'master-spread' || layers.master);

  const unavailableObjects = [
    ...visibleImages.filter((im) => !im.worldBounds || im.geometry?.geometryResolution !== 'resolved'),
    ...visibleFrames.filter((tf) => !tf.worldBounds || tf.geometry?.geometryResolution !== 'resolved'),
  ];

  const spreadFindings = findings.filter(
    (finding) =>
      spreadFrames.some((frame) => frame.frameId === finding.targetId) ||
      spreadImages.some((frame) => frame.frameId === finding.targetId)
  );

  const renderedFrameBounds = useMemo(() => {
    const boxes: Array<{ top: number; left: number; bottom: number; right: number }> = [];
    if (layers.image) {
      for (const im of visibleImages) {
        if (layers.resolved && im.geometry?.geometryResolution === 'resolved' && im.worldBounds) {
          boxes.push(im.worldBounds);
        }
      }
    }
    if (layers.text) {
      for (const tf of visibleFrames) {
        const resolution = tf.geometry?.geometryResolution;
        const b =
          resolution === 'resolved' && layers.resolved
            ? tf.worldBounds
            : resolution === 'ambiguous' && layers.ambiguous && tf.geometry?.coordinateFrame === 'spread-world'
            ? tf.worldBounds
            : null;
        if (b) boxes.push(b);
      }
    }
    return boxes;
  }, [layers.ambiguous, layers.image, layers.resolved, layers.text, visibleFrames, visibleImages]);

  const spreadEnvelope = useMemo(
    () =>
      computeSpreadWorldEnvelope({
        pages: activeSpread.pages,
        frameBounds: renderedFrameBounds,
      }),
    [activeSpread.pages, renderedFrameBounds]
  );

  const { viewBoxString, clampedZoom } = useMemo(
    () => computeZoomedViewBox(spreadEnvelope.viewBox, zoom),
    [spreadEnvelope.viewBox, zoom]
  );

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(SPREAD_CANVAS_MIN_ZOOM, Number((prev - SPREAD_CANVAS_ZOOM_STEP).toFixed(2))));
  };

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(SPREAD_CANVAS_MAX_ZOOM, Number((prev + SPREAD_CANVAS_ZOOM_STEP).toFixed(2))));
  };

  const handleFitSpread = () => {
    setZoom(1);
  };

  const zoomPercent = Math.round(clampedZoom * 100);
  const showFooter =
    layers.raw ||
    layers.resolved ||
    layers.ambiguous ||
    unavailableObjects.length > 0 ||
    (layers.findings && spreadFindings.length > 0);

  return (
    <>
      {/* Keyboard-accessible Zoom Controls */}
      <div
        role="toolbar"
        aria-label="Forma görünüm yakınlaştırma kontrolleri"
        className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleZoomOut}
            disabled={clampedZoom <= SPREAD_CANVAS_MIN_ZOOM}
            aria-controls="structural-spread-canvas"
            aria-label="Formayı uzaklaştır"
            className="px-2 py-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] text-[#1C1917] font-mono hover:bg-[#E7E2D8] disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] focus-visible:ring-offset-1"
          >
            − Uzaklaştır
          </button>
          <button
            type="button"
            onClick={handleFitSpread}
            aria-pressed={clampedZoom === 1}
            aria-controls="structural-spread-canvas"
            aria-label="Formaya sığdır"
            className="px-2 py-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] text-[#1C1917] font-medium hover:bg-[#E7E2D8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] focus-visible:ring-offset-1"
          >
            Formaya sığdır
          </button>
          <button
            type="button"
            onClick={handleZoomIn}
            disabled={clampedZoom >= SPREAD_CANVAS_MAX_ZOOM}
            aria-controls="structural-spread-canvas"
            aria-label="Formayı yakınlaştır"
            className="px-2 py-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] text-[#1C1917] font-mono hover:bg-[#E7E2D8] disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9A3412] focus-visible:ring-offset-1"
          >
            + Yakınlaştır
          </button>
        </div>
        <span
          data-testid="structural-spread-zoom-level"
          aria-live="polite"
          className="font-mono tabular-nums text-[#57534E]"
        >
          Yakınlaştırma: {zoomPercent}%
        </span>
      </div>

      {/* Interactive SVG Spread Schematic */}
      <svg
        id="structural-spread-canvas"
        viewBox={viewBoxString}
        className="w-full h-auto bg-[#E2DDD3] border border-[#D6CEBE] rounded"
        role="group"
        aria-label={`Forma ${activeSpread.spreadId} yaklaşık yapısal IDML şeması`}
      >
        {/* Pages */}
        {activeSpread.pages.map((page, pIdx) => {
          const b = page.worldBounds ?? page.geometricBounds ?? {
            top: 0,
            left: pIdx * 595.28,
            bottom: 841.89,
            right: (pIdx + 1) * 595.28,
          };
          const w = Math.max(100, b.right - b.left);
          const h = Math.max(100, b.bottom - b.top);
          const margins = page.marginsPt;
          const marginWidth = margins ? w - margins.left - margins.right : 0;
          const marginHeight = margins ? h - margins.top - margins.bottom : 0;
          return (
            <g key={page.pageId}>
              <rect
                x={b.left}
                y={b.top}
                width={w}
                height={h}
                fill="#FBF9F5"
                stroke="#A8A29E"
                strokeWidth={2}
              />
              {/* Real IDML Margin Guide (rendered only when measured from MarginPreference) */}
              {margins && marginWidth > 0 && marginHeight > 0 && (
                <rect
                  data-margin-guide={page.pageId}
                  x={b.left + margins.left}
                  y={b.top + margins.top}
                  width={marginWidth}
                  height={marginHeight}
                  fill="none"
                  stroke="#A8A29E"
                  strokeOpacity={0.75}
                  strokeDasharray="6 4"
                  strokeWidth={1.5}
                />
              )}
              <text
                x={b.left + 24}
                y={b.bottom - 20}
                fontSize="18"
                fontFamily="IBM Plex Mono, monospace"
                fill="#57534E"
              >
                Sayfa {page.name} ({page.pageId})
              </text>
            </g>
          );
        })}

        {/* Image Frames */}
        {layers.image && visibleImages.map((im) => {
          const b = layers.resolved && im.geometry?.geometryResolution === 'resolved' ? im.worldBounds : null;
          if (!b) return null;
          const w = Math.max(40, b.right - b.left);
          const h = Math.max(40, b.bottom - b.top);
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
                strokeWidth={2}
              />
              <line
                x1={b.left}
                y1={b.top}
                x2={b.right}
                y2={b.bottom}
                stroke="#93C5FD"
                strokeWidth={1.5}
              />
              <line
                x1={b.right}
                y1={b.top}
                x2={b.left}
                y2={b.bottom}
                stroke="#93C5FD"
                strokeWidth={1.5}
              />
              {layers.identity && (
                <text
                  x={b.left + 14}
                  y={b.top + 28}
                  fontSize="16"
                  fontFamily="IBM Plex Mono, monospace"
                  fill="#1E3A8A"
                  fontWeight="600"
                >
                  [Görsel Çerçevesi: {im.frameId}]
                </text>
              )}
              {layers.identity && (
                <text
                  x={b.left + 14}
                  y={b.top + 50}
                  fontSize="14"
                  fontFamily="IBM Plex Mono, monospace"
                  fill="#1E40AF"
                >
                  {im.linkedResourceUri ?? 'Bağlı URI Yok'}
                </text>
              )}
              {layers.pages && (
                <text x={b.left + 14} y={b.top + 70} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#1E3A8A">
                  Page: {im.geometry?.pageAssignment?.candidatePageIds.join(', ') || im.pageName || 'unassigned'}
                </text>
              )}
              {layers.findings && (
                <text x={b.left + 14} y={b.top + 88} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#B45309">
                  {im.geometry?.geometryResolution ?? 'unsupported'}
                </text>
              )}
            </g>
          );
        })}

        {/* TextFrames */}
        {layers.text && visibleFrames.map((tf) => {
          const resolution = tf.geometry?.geometryResolution;
          const b =
            resolution === 'resolved' && layers.resolved
              ? tf.worldBounds
              : resolution === 'ambiguous' && layers.ambiguous && tf.geometry?.coordinateFrame === 'spread-world'
              ? tf.worldBounds
              : null;
          if (!b) return null;
          const w = Math.max(40, b.right - b.left);
          const h = Math.max(40, b.bottom - b.top);
          const isSelected = selectedFrameId === tf.frameId;
          const strokeColor = !tf.parentStoryResolved
            ? '#DC2626'
            : isSelected
            ? '#9A3412'
            : '#15803D';

          const pageText =
            tf.geometry?.pageAssignment?.status === 'resolved'
              ? `Page ${tf.pageId ?? tf.pageName ?? ''}`
              : `Candidates: ${tf.geometry?.pageAssignment?.candidatePageIds.join(', ') || 'none'}`;
          const ambiguousText = `Ambiguous: ${tf.geometry?.pageAssignment?.reason ?? 'reason unavailable'}`;
          const frameFindings = findings.filter((finding) => finding.targetId === tf.frameId);
          const threadText =
            tf.previousFrameId || tf.nextFrameId
              ? `Zincir: ${tf.previousFrameId ?? 'baş'} → ${tf.nextFrameId ?? 'son'}`
              : null;
          const identityText = `TextFrame: ${tf.frameId} ParentStory: "${tf.parentStoryId ?? 'n'}" ${tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}`;
          const visibleLabelParts: string[] = [];
          if (layers.identity) visibleLabelParts.push(identityText);
          if (layers.pages) visibleLabelParts.push(pageText);
          if (layers.ambiguous && resolution === 'ambiguous') visibleLabelParts.push(ambiguousText);
          if (layers.findings) {
            for (const finding of frameFindings) {
              visibleLabelParts.push(`${finding.severity}: ${finding.code}`);
            }
          }
          if (threadText) visibleLabelParts.push(threadText);
          const frameAriaLabel =
            visibleLabelParts.length > 0 ? visibleLabelParts.join(' ') : identityText;

          return (
            <g
              key={tf.frameId}
              tabIndex={0}
              role="button"
              aria-pressed={isSelected}
              aria-label={frameAriaLabel}
              onClick={() => onSelectFrame(tf.frameId, tf.parentStoryId)}
              onKeyDown={(event) => {
                handleStructuralFrameKeyDown(event, () => onSelectFrame(tf.frameId, tf.parentStoryId));
              }}
              className="cursor-pointer focus:outline-none focus-visible:outline-2 focus-visible:outline-[#9A3412] focus-visible:outline-offset-2"
            >
              <rect
                x={b.left}
                y={b.top}
                width={w}
                height={h}
                fill={
                  resolution === 'ambiguous'
                    ? '#FEF3C7'
                    : !tf.parentStoryResolved
                    ? '#FEE2E2'
                    : isSelected
                    ? '#FFEDD5'
                    : '#DCFCE7'
                }
                fillOpacity={0.65}
                stroke={strokeColor}
                strokeWidth={isSelected ? 4 : 2}
              />
              {tf.columnCount === 2 && (
                <line
                  x1={b.left + w / 2}
                  y1={b.top}
                  x2={b.left + w / 2}
                  y2={b.bottom}
                  stroke={strokeColor}
                  strokeDasharray="5 5"
                  strokeWidth={1.5}
                />
              )}
              {layers.identity && (
                <text
                  aria-hidden="true"
                  x={b.left + 12}
                  y={b.top + 26}
                  fontSize="16"
                  fontFamily="IBM Plex Mono, monospace"
                  fill="#1C1917"
                  fontWeight="600"
                >
                  TextFrame: {tf.frameId}{' '}
                </text>
              )}
              {layers.identity && (
                <text
                  aria-hidden="true"
                  x={b.left + 12}
                  y={b.top + 48}
                  fontSize="15"
                  fontFamily="IBM Plex Mono, monospace"
                  fill={!tf.parentStoryResolved ? '#DC2626' : '#15803D'}
                >
                  ParentStory: &quot;{tf.parentStoryId ?? 'n'}&quot;{' '}
                  {tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}{' '}
                </text>
              )}
              {layers.pages && (
                <text aria-hidden="true" x={b.left + 12} y={b.top + 88} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#57534E">
                  {pageText}{' '}
                </text>
              )}
              {layers.ambiguous && resolution === 'ambiguous' && (
                <text aria-hidden="true" x={b.left + 12} y={b.top + 106} fontSize="12" fill="#92400E">
                  {ambiguousText}{' '}
                </text>
              )}
              {layers.findings &&
                frameFindings.map((finding) => (
                  <text key={finding.findingId} aria-hidden="true" x={b.left + 12} y={b.bottom - 8} fontSize="11" fill="#B45309">
                    {finding.severity}: {finding.code}{' '}
                  </text>
                ))}
              {threadText && (
                <text
                  aria-hidden="true"
                  x={b.left + 12}
                  y={b.top + 70}
                  fontSize="13"
                  fontFamily="IBM Plex Mono, monospace"
                  fill="#57534E"
                >
                  {threadText}{' '}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {/* HTML Footer for Legends, Notices, and Validation Findings */}
      {showFooter && (
        <div
          data-testid="structural-spread-footer"
          className="mt-2 space-y-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-2 text-[11px] font-mono leading-relaxed"
        >
          {(layers.raw || layers.resolved) && (
            <p aria-label="Coordinate evidence legend" className="text-[#44403C]">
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
          {unavailableObjects.length > 0 && (
            <p aria-label="Unavailable geometry notice" className="text-[#7C2D12]">
              Geometri kullanılamıyor: {unavailableObjects.length} nesne forma üzerinde konumlandırılamadı; kimlik ve ham koordinatlar denetçide listelenir.
            </p>
          )}
          {layers.findings && spreadFindings.length > 0 && (
            <ul aria-label="Validation findings" className="space-y-0.5 text-[#B45309]">
              {spreadFindings.map((finding) => (
                <li key={finding.findingId} aria-label="Validation finding">
                  Finding {finding.severity}: {finding.code} · {finding.targetId ?? finding.filePath ?? ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
