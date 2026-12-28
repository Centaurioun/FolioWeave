import React from 'react';
import type { IdmlInspectionReport, IdmlValidationFinding } from '../../packages/contracts/src/index.ts';
import { DEFAULT_GEOMETRY_LAYERS, type GeometryLayers } from './StructuralGeometryInspector.tsx';

type StructuralSpread = IdmlInspectionReport['spreads'][number];
type StructuralImage = IdmlInspectionReport['imageFrames'][number];
type StructuralTextFrame = IdmlInspectionReport['textFrames'][number];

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
  const unavailableObjects = [
    ...spreadImages.filter((im) => (im.spreadType !== 'master-spread' || layers.master) && (!im.worldBounds || im.geometry?.geometryResolution !== 'resolved')),
    ...spreadFrames.filter((tf) => (tf.spreadType !== 'master-spread' || layers.master) && (!tf.worldBounds || tf.geometry?.geometryResolution !== 'resolved')),
  ];
  return (<>
                  {/* Interactive SVG Spread Schematic */}
                  <svg
                    id="structural-spread-canvas"
                    viewBox="-20 -20 1240 940"
                    className="w-full h-auto bg-[#E2DDD3] border border-[#D6CEBE] rounded"
                    role="img"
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
                          {/* Margin Guide */}
                          <rect
                            x={b.left + 48}
                            y={b.top + 60}
                            width={Math.max(20, w - 96)}
                            height={Math.max(20, h - 120)}
                            fill="none"
                            stroke="#E7E2D8"
                            strokeDasharray="6 4"
                            strokeWidth={1.5}
                          />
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
                    {layers.image && spreadImages.filter((im) => im.spreadType !== 'master-spread' || layers.master).map((im) => {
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
                          {layers.identity && <text
                            x={b.left + 14}
                            y={b.top + 28}
                            fontSize="16"
                            fontFamily="IBM Plex Mono, monospace"
                            fill="#1E3A8A"
                            fontWeight="600"
                          >
                            [Görsel Çerçevesi: {im.frameId}]
                          </text>}
                          {layers.identity && <text
                            x={b.left + 14}
                            y={b.top + 50}
                            fontSize="14"
                            fontFamily="IBM Plex Mono, monospace"
                            fill="#1E40AF"
                          >
                            {im.linkedResourceUri ?? 'Bağlı URI Yok'}
                          </text>}
                          {layers.pages && <text x={b.left + 14} y={b.top + 70} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#1E3A8A">Page: {im.geometry?.pageAssignment?.candidatePageIds.join(', ') || im.pageName || 'unassigned'}</text>}
                          {layers.findings && <text x={b.left + 14} y={b.top + 88} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#B45309">{im.geometry?.geometryResolution ?? 'unsupported'}</text>}
                        </g>
                      );
                    })}

                    {/* TextFrames */}
                    {layers.text && spreadFrames.filter((tf) => tf.spreadType !== 'master-spread' || layers.master).map((tf) => {
                      const resolution = tf.geometry?.geometryResolution;
                      const b = resolution === 'resolved' && layers.resolved ? tf.worldBounds : resolution === 'ambiguous' && layers.ambiguous && tf.geometry?.coordinateFrame === 'spread-world' ? tf.worldBounds : null;
                      if (!b) return null;
                      const w = Math.max(40, b.right - b.left);
                      const h = Math.max(40, b.bottom - b.top);
                      const isSelected = selectedFrameId === tf.frameId;
                      const strokeColor = !tf.parentStoryResolved
                        ? '#DC2626'
                        : isSelected
                        ? '#9A3412'
                        : '#15803D';

                      return (
                        <g
                          key={tf.frameId}
                          onClick={() => onSelectFrame(tf.frameId, tf.parentStoryId)}
                          className="cursor-pointer"
                        >
                          <rect
                            x={b.left}
                            y={b.top}
                            width={w}
                            height={h}
                            fill={resolution === 'ambiguous' ? '#FEF3C7' :
                              !tf.parentStoryResolved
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
                          {layers.identity && <text
                            x={b.left + 12}
                            y={b.top + 26}
                            fontSize="16"
                            fontFamily="IBM Plex Mono, monospace"
                            fill="#1C1917"
                            fontWeight="600"
                          >
                            TextFrame: {tf.frameId}
                          </text>}
                          {layers.identity && <text
                            x={b.left + 12}
                            y={b.top + 48}
                            fontSize="15"
                            fontFamily="IBM Plex Mono, monospace"
                            fill={!tf.parentStoryResolved ? '#DC2626' : '#15803D'}
                          >
                            ParentStory: &quot;{tf.parentStoryId ?? 'n'}&quot;{' '}
                            {tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}
                          </text>}
                          {layers.pages && <text x={b.left + 12} y={b.top + 88} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#57534E">{tf.geometry?.pageAssignment?.status === 'resolved' ? `Page ${tf.pageId ?? tf.pageName ?? ''}` : `Candidates: ${tf.geometry?.pageAssignment?.candidatePageIds.join(', ') || 'none'}`}</text>}
                          {layers.ambiguous && resolution === 'ambiguous' && <text x={b.left + 12} y={b.top + 106} fontSize="12" fill="#92400E">Ambiguous: {tf.geometry?.pageAssignment?.reason ?? 'reason unavailable'}</text>}
                          {layers.findings && findings.filter((finding) => finding.targetId === tf.frameId).map((finding) => <text key={finding.findingId} x={b.left + 12} y={b.bottom - 8} fontSize="11" fill="#B45309">{finding.severity}: {finding.code}</text>)}
                          {(tf.previousFrameId || tf.nextFrameId) && (
                            <text
                              x={b.left + 12}
                              y={b.top + 70}
                              fontSize="13"
                              fontFamily="IBM Plex Mono, monospace"
                              fill="#57534E"
                            >
                              Zincir: {tf.previousFrameId ?? 'baş'} → {tf.nextFrameId ?? 'son'}
                            </text>
                          )}
                        </g>
                      );
                    })}
                    {(layers.raw || layers.resolved) && <g aria-label="Coordinate evidence legend"><text x="16" y="862" fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#44403C">{layers.raw ? 'Raw object coordinates are listed in inspector; no cross-frame transform inferred.' : ''}{layers.raw && layers.resolved ? ' · ' : ''}{layers.resolved ? 'Resolved overlays require resolved spread-world bounds.' : ''}</text></g>}
                    {layers.ambiguous && <g aria-label="Ambiguous geometry notice"><text x="16" y="846" fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#92400E">Ambiguous raw-object bounds remain in inspector; no spread placement inferred.</text></g>}
                    {unavailableObjects.length > 0 && <g aria-label="Unavailable geometry notice"><text x="16" y="890" fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#7C2D12">Geometri kullanılamıyor: {unavailableObjects.length} nesne forma üzerinde konumlandırılamadı; kimlik ve ham koordinatlar denetçide listelenir.</text></g>}
                    {layers.findings && findings.filter((finding) => spreadFrames.some((frame) => frame.frameId === finding.targetId) || spreadImages.some((frame) => frame.frameId === finding.targetId)).map((finding, index) => <g key={finding.findingId} aria-label="Validation finding"><text x="16" y={828 - index * 14} fontSize="11" fontFamily="IBM Plex Mono, monospace" fill="#B45309">Finding {finding.severity}: {finding.code} · {finding.targetId ?? finding.filePath ?? ''}</text></g>)}
                  </svg>

</>);
}
