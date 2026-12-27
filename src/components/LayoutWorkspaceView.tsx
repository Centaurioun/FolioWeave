import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  FileArchive,
  FileText,
  Layers,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  EditOperation,
  IdmlInspectionReport,
  IdmlValidationFinding,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  IssueCompositionRecord,
  VersionedIssuePlan,
  IssueCompositionRequest,
} from '../../packages/contracts/src/index.ts';
import {
  computeSpreadWorldEnvelope,
  computeZoomedViewBox,
  SPREAD_CANVAS_MAX_ZOOM,
  SPREAD_CANVAS_MIN_ZOOM,
  SPREAD_CANVAS_ZOOM_STEP,
} from '../../packages/idml-core/src/structural-preview.ts';
import { EditableIssueComposerPanel } from './EditableIssueComposerPanel.tsx';
import { EditorialComparisonView } from './EditorialComparisonView.tsx';
import { StructuralGeometryInspector, DEFAULT_GEOMETRY_LAYERS, GeometryLayers } from './StructuralGeometryInspector.tsx';
import { DesignerContextSummary, DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';
import { StoryFlowReviewPanel } from './StoryFlowReviewPanel.tsx';

type StructuralSpread = IdmlInspectionReport['spreads'][number];
type StructuralImage = IdmlInspectionReport['imageFrames'][number];
type StructuralTextFrame = IdmlInspectionReport['textFrames'][number];

export function resolveSupportedWorkspaceArticleId(articleId: string | undefined, fileId: string, storyId: string | undefined, plan: VersionedIssuePlan | null | undefined, report: IdmlInspectionReport | undefined): string | undefined {
  if (!articleId || !storyId || !plan || !report || report.fileId !== fileId) return undefined;
  const planned = plan.articles.find((item) => item.articleId === articleId && item.targetIssueFileId === fileId && item.targetStoryId === storyId);
  const story = report.stories.find((item) => item.storyId === storyId);
  return planned && story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? articleId : undefined;
}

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

export function StructuralSpreadCanvas({ activeSpread, spreadImages, spreadFrames, selectedFrameId, onSelectFrame, layers = DEFAULT_GEOMETRY_LAYERS, findings = [] }: { activeSpread: StructuralSpread; spreadImages: StructuralImage[]; spreadFrames: StructuralTextFrame[]; selectedFrameId: string | null; onSelectFrame: (frameId: string, storyId?: string | null) => void; layers?: GeometryLayers; findings?: IdmlValidationFinding[] }) {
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

  return (<>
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
                    {layers.text && visibleFrames.map((tf) => {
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
                            aria-hidden="true"
                            x={b.left + 12}
                            y={b.top + 26}
                            fontSize="16"
                            fontFamily="IBM Plex Mono, monospace"
                            fill="#1C1917"
                            fontWeight="600"
                          >
                            TextFrame: {tf.frameId}{' '}
                          </text>}
                          {layers.identity && <text
                            aria-hidden="true"
                            x={b.left + 12}
                            y={b.top + 48}
                            fontSize="15"
                            fontFamily="IBM Plex Mono, monospace"
                            fill={!tf.parentStoryResolved ? '#DC2626' : '#15803D'}
                          >
                            ParentStory: &quot;{tf.parentStoryId ?? 'n'}&quot;{' '}
                            {tf.parentStoryResolved ? '(Aktif)' : '(KIRIK!)'}{' '}
                          </text>}
                          {layers.pages && <text aria-hidden="true" x={b.left + 12} y={b.top + 88} fontSize="12" fontFamily="IBM Plex Mono, monospace" fill="#57534E">{pageText}{' '}</text>}
                          {layers.ambiguous && resolution === 'ambiguous' && <text aria-hidden="true" x={b.left + 12} y={b.top + 106} fontSize="12" fill="#92400E">{ambiguousText}{' '}</text>}
                          {layers.findings && frameFindings.map((finding) => <text key={finding.findingId} aria-hidden="true" x={b.left + 12} y={b.bottom - 8} fontSize="11" fill="#B45309">{finding.severity}: {finding.code}{' '}</text>)}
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

</>);
}

type CompletedIssueCompositionRecord = IssueCompositionRecord & {
  lifecycleStatus: 'completed';
  derivativeArtifactId: string;
  qcArtifactId: string;
  idmlSourceFileId: string;
  articles: Array<{ articleId: string }>;
};

function isCompletedIssueCompositionRecord(record: IssueCompositionRecord): record is CompletedIssueCompositionRecord {
  return 'lifecycleStatus' in record && record.lifecycleStatus === 'completed' &&
    'idmlSourceFileId' in record && typeof record.derivativeArtifactId === 'string' &&
    typeof record.qcArtifactId === 'string' && Array.isArray(record.articles);
}

interface LayoutWorkspaceViewProps {
  projectId: string;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  selectedIdmlFileId?: string;
  onSelectIdmlFile?: (fileId: string) => void;
  selectedPdfFileId?: string;
  onSelectPdfFile?: (fileId: string) => void;
  onValidateOperation: (payload: {
    fileId: string;
    operation: EditOperation;
  }) => Promise<{
    valid: boolean;
    authorizationStatus?: string;
    nativeMutationEnabled?: boolean;
    message?: string;
    error?: string;
  }>;
  onRequestAISuggestion: (articleId: string) => Promise<void>;
  aiAvailable: boolean;
  isBusy: boolean;
  plan?: VersionedIssuePlan;
  issueCompositions?: IssueCompositionRecord[];
  onComposeIssue?: (request: IssueCompositionRequest) => Promise<{ composition: IssueCompositionRecord; idmlDownloadUrl: string; qcDownloadUrl: string }>;
  workspaceSelection?: DesignerWorkspaceSelection | null;
  onWorkspaceSelectionChange?: (selection: DesignerWorkspaceSelection | null) => void;
}

export const LayoutWorkspaceView: React.FC<LayoutWorkspaceViewProps> = ({
  files,
  projectId,
  idmlReports,
  articles,
  selectedIdmlFileId = '',
  onSelectIdmlFile,
  selectedPdfFileId = '',
  onSelectPdfFile,
  onValidateOperation,
  onRequestAISuggestion,
  aiAvailable,
  isBusy,
  plan,
  issueCompositions = [],
  onComposeIssue,
  workspaceSelection,
  onWorkspaceSelectionChange,
}) => {
  const idmlFiles = useMemo(() => files.filter((f) => f.kind === 'idml'), [files]);
  const nonSampleIdmlSources = useMemo(() => idmlFiles.filter((file) => !file.isSampleData), [idmlFiles]);
  const nonSampleArticles = useMemo(() => articles.filter((article) => !article.isSampleData), [articles]);
  const pdfFiles = useMemo(() => files.filter((f) => f.kind === 'pdf'), [files]);

  const [previewMode, setPreviewMode] = useState<'idml-schematic' | 'source-pdf' | 'comparison'>('idml-schematic');
  const [selectedSpreadIndex, setSelectedSpreadIndex] = useState(0);
  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null);
  const [geometryLayers, setGeometryLayers] = useState<GeometryLayers>(DEFAULT_GEOMETRY_LAYERS);
  const toggleGeometryLayer = (layer: keyof GeometryLayers) => setGeometryLayers((current) => ({ ...current, [layer]: !current[layer] }));
  const [selectedStoryId, setSelectedStoryId] = useState<string | null>(null);
  const [composerConfirmed, setComposerConfirmed] = useState(false);
  const [composerStatus, setComposerStatus] = useState<'idle' | 'loading' | 'refused' | 'success' | 'error'>('idle');
  const [composerMessage, setComposerMessage] = useState('');
  const [composedRecord, setComposedRecord] = useState<{
    projectId: string;
    record: IssueCompositionRecord;
  } | null>(null);
  const [selectedCompositionId, setSelectedCompositionId] = useState('');

  // Semantic EditOperation tester state
  const [bindingConfirmedCheckbox, setBindingConfirmedCheckbox] = useState(true);
  const [validationResult, setValidationResult] = useState<{
    valid: boolean;
    text: string;
  } | null>(null);

  const resolvedIdmlFileId = useMemo(() => {
    if (selectedIdmlFileId && idmlFiles.some((f) => f.fileId === selectedIdmlFileId)) {
      return selectedIdmlFileId;
    }
    return idmlFiles[0]?.fileId ?? '';
  }, [idmlFiles, selectedIdmlFileId]);

  const activePdfFile = useMemo(
    () => pdfFiles.find((f) => f.fileId === selectedPdfFileId) ?? pdfFiles[0] ?? null,
    [pdfFiles, selectedPdfFileId]
  );
  const resolvedPdfFileId = activePdfFile?.fileId ?? '';

  const activeReport = useMemo(() => {
    return resolvedIdmlFileId ? idmlReports[resolvedIdmlFileId] : undefined;
  }, [idmlReports, resolvedIdmlFileId]);

  const activeSpread = useMemo(() => {
    if (!activeReport) return null;
    return activeReport.spreads[selectedSpreadIndex] ?? activeReport.spreads[0] ?? null;
  }, [activeReport, selectedSpreadIndex]);

  const previousWorkspaceContextRef = useRef({
    projectId,
    idmlFileId: resolvedIdmlFileId,
  });
  const workspaceContextEpochRef = useRef(0);

  useEffect(() => {
    const previous = previousWorkspaceContextRef.current;
    if (previous.projectId === projectId && previous.idmlFileId === resolvedIdmlFileId) {
      return;
    }
    workspaceContextEpochRef.current += 1;
    previousWorkspaceContextRef.current = {
      projectId,
      idmlFileId: resolvedIdmlFileId,
    };
    setSelectedSpreadIndex(0);
    setSelectedFrameId(null);
    setSelectedStoryId(null);
    setValidationResult(null);
    setComposerConfirmed(false);
    setComposerStatus('idle');
    setComposerMessage('');
    setComposedRecord(null);
    setSelectedCompositionId('');
  }, [projectId, resolvedIdmlFileId]);

  useEffect(() => {
    if (!workspaceSelection) return;
    const targetFile = idmlFiles.find((file) => file.fileId === workspaceSelection.fileId);
    const report = targetFile ? idmlReports[targetFile.fileId] : undefined;
    if (!report) return;
    if (report.fileId !== selectedIdmlFileId) {
      onSelectIdmlFile?.(report.fileId);
    }
    const spreadIndex = workspaceSelection.spreadId ? report.spreads.findIndex((spread) => spread.spreadId === workspaceSelection.spreadId) : -1;
    setSelectedSpreadIndex(spreadIndex >= 0 ? spreadIndex : 0);
    const requestedFrame = workspaceSelection.frameId ? [...report.textFrames, ...report.imageFrames].find((item) => item.frameId === workspaceSelection.frameId) : undefined;
    const frameSpreadId = requestedFrame?.spreadId;
    const frame = requestedFrame && (!workspaceSelection.spreadId || workspaceSelection.spreadId === frameSpreadId) ? requestedFrame : undefined;
    setSelectedFrameId(frame?.frameId ?? null);
    const requestedStory = workspaceSelection.storyId ? report.stories.find((story) => story.storyId === workspaceSelection.storyId) : undefined;
    const frameStoryId = frame && 'parentStoryId' in frame ? frame.parentStoryId : undefined;
    const storyMatchesFrame = !frame || frameStoryId === requestedStory?.storyId;
    const storyMatchesSpread = !workspaceSelection.spreadId || requestedStory?.referencedOnSpreadIds.includes(workspaceSelection.spreadId);
    setSelectedStoryId(requestedStory && storyMatchesFrame && storyMatchesSpread ? requestedStory.storyId : null);
  }, [idmlFiles, idmlReports, onSelectIdmlFile, selectedIdmlFileId, workspaceSelection]);

  const spreadFrames = useMemo(() => {
    if (!activeReport || !activeSpread) return [];
    return activeReport.textFrames.filter((tf) => tf.spreadId === activeSpread.spreadId);
  }, [activeReport, activeSpread]);

  const spreadImages = useMemo(() => {
    if (!activeReport || !activeSpread) return [];
    return activeReport.imageFrames.filter((im) => im.spreadId === activeSpread.spreadId);
  }, [activeReport, activeSpread]);

  const currentStory = useMemo(() => {
    if (!activeReport) return null;
    if (selectedStoryId) {
      return activeReport.stories.find((s) => s.storyId === selectedStoryId) ?? null;
    }
    if (selectedFrameId) {
      const tf = activeReport.textFrames.find((f) => f.frameId === selectedFrameId);
      if (tf?.parentStoryId) {
        return activeReport.stories.find((s) => s.storyId === tf.parentStoryId) ?? null;
      }
      return null;
    }
    return activeReport.stories[0] ?? null;
  }, [activeReport, selectedFrameId, selectedStoryId]);
  const contextFrame = selectedFrameId ? activeReport?.textFrames.find((frame) => frame.frameId === selectedFrameId) : undefined;
  const contextStory = selectedStoryId
    ? activeReport?.stories.find((story) => story.storyId === selectedStoryId)
    : contextFrame?.parentStoryId ? activeReport?.stories.find((story) => story.storyId === contextFrame.parentStoryId) : undefined;
  const supportedArticleId = resolveSupportedWorkspaceArticleId(workspaceSelection?.articleId, activeReport?.fileId ?? '', contextStory?.storyId, plan, activeReport);
  const currentStorySafe = currentStory?.isActive === true && currentStory.storyContext === 'document-active' && currentStory.editSafety === 'safe-editable';

  const handleSelectFrame = (frameId: string, storyId?: string | null) => {
    setSelectedFrameId(frameId);
    const story = storyId ? activeReport?.stories.find((item) => item.storyId === storyId) : undefined;
    const safeStoryId = story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? story.storyId : undefined;
    setSelectedStoryId(safeStoryId ?? null);
    setValidationResult(null);
    if (activeReport) {
      const articleId = resolveSupportedWorkspaceArticleId(workspaceSelection?.articleId, activeReport.fileId, safeStoryId, plan, activeReport);
      onWorkspaceSelectionChange?.({ fileId: activeReport.fileId, ...(activeSpread ? { spreadId: activeSpread.spreadId } : {}), frameId, ...(safeStoryId ? { storyId: safeStoryId } : {}), ...(articleId ? { articleId } : {}) });
    }
  };

  const handleTestOperation = async (targetStoryId: string) => {
    if (!activeReport) return;
    const operationEpoch = workspaceContextEpochRef.current;
    const preservedFrame = activeReport.textFrames.find((frame) => frame.parentStoryId === targetStoryId);
    const op: EditOperation = {
      schemaVersion: SCHEMA_VERSION,
      operationId: `op-test-${targetStoryId}`,
      documentFingerprint: activeReport.documentFingerprint,
      operation: 'replace_story_content',
      target: {
        storyId: targetStoryId,
        frameId: selectedFrameId ?? undefined,
      },
      sourceArticleId: articles[0]?.articleId,
      bindingState: bindingConfirmedCheckbox ? 'confirmed' : 'inferred',
      preconditions: [
        {
          field: 'document.sha256',
          operator: 'unchanged-hash',
          value: activeReport.sha256,
        },
      ],
      preserve: preservedFrame ? [`frame:${preservedFrame.frameId}.parentStoryId`] : [],
      requiresApproval: true,
    };

    const res = await onValidateOperation({
      fileId: activeReport.fileId,
      operation: op,
    });
    if (operationEpoch !== workspaceContextEpochRef.current) return;

    setValidationResult({
      valid: res.valid,
      text: res.valid
        ? res.message || 'Salt okunur ön kontrol tamamlandı.'
        : res.error || 'Ön kontrol reddedildi.',
    });
  };

  const handleCompose = useCallback(async (request: IssueCompositionRequest) => {
    if (!resolvedIdmlFileId || !onComposeIssue || !plan || request.projectId !== projectId || request.planId !== plan.planId || request.planVersion !== plan.version || request.idmlSourceFileId !== resolvedIdmlFileId) {
      setComposerStatus('refused');
      setComposerMessage('Proje, IDML kaynağı veya sayı planı teklif onayından sonra değişti.');
      setComposerConfirmed(false);
      return;
    }
    const operationEpoch = workspaceContextEpochRef.current;
    setComposerStatus('loading');
    setComposerMessage('');
    try {
      const result = await onComposeIssue(request);
      if (operationEpoch !== workspaceContextEpochRef.current) return;
      setComposedRecord({ projectId, record: result.composition });
      setSelectedCompositionId(result.composition.compositionId);
      setComposerStatus('success');
      setComposerMessage(`Tamamlanmış kayıt ${result.composition.compositionId} olarak kaydedildi.`);
    } catch (error) {
      if (operationEpoch !== workspaceContextEpochRef.current) return;
      setComposerStatus('error');
      setComposerMessage((error as Error).message);
    }
  }, [onComposeIssue, plan, projectId, resolvedIdmlFileId]);

  const handleComposerSourceIdmlChange = useCallback((fileId: string) => {
    onSelectIdmlFile?.(fileId);
    setComposerConfirmed(false);
    setComposedRecord(null);
    setComposerStatus('idle');
    setComposerMessage('');
    setSelectedCompositionId('');
    setSelectedStoryId(null);
    setSelectedFrameId(null);
    setSelectedSpreadIndex(0);
  }, [onSelectIdmlFile]);

  const completedCompositions = [...issueCompositions]
    .filter(isCompletedIssueCompositionRecord)
    .filter((record) => record.idmlSourceFileId === (activeReport?.fileId ?? ''))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selectedPersistedComposition = completedCompositions.find((record) => record.compositionId === selectedCompositionId);
  const activeComposedRecord = composedRecord?.projectId === projectId ? composedRecord.record : null;
  const shownComposition = activeComposedRecord ?? selectedPersistedComposition ?? completedCompositions[0];
  const shownCompositionArticleCount = shownComposition && Array.isArray(shownComposition.articles) ? shownComposition.articles.length : 1;

  return (
    <div className="space-y-6">
      {/* Workspace Header & Mode Bar */}
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4 pb-5 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            06. Üç Sütunlu Mizanpaj Çalışma Alanı (Sayfalar · Prova · İnceleme)
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            Yapısal Forma Şeması, Kaynak PDF Provası ve Semantik Doğrulayıcı
          </h1>
        </div>

        <div role="group" aria-label="Önizleme türünü seçin" className="flex flex-wrap items-center gap-1 p-1 bg-[#EBE6DF] rounded-md shrink-0">
          <button
            type="button"
            aria-pressed={previewMode === 'idml-schematic'}
            onClick={() => setPreviewMode('idml-schematic')}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              previewMode === 'idml-schematic'
                ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs'
                : 'text-[#57534E] hover:text-[#1C1917]'
            }`}
          >
            Yaklaşık Yapısal IDML Önizlemesi
          </button>
          <button type="button" aria-pressed={previewMode === 'comparison'} onClick={() => setPreviewMode('comparison')} className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${previewMode === 'comparison' ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs' : 'text-[#57534E] hover:text-[#1C1917]'}`}>
            Yan Yana Karşılaştır
          </button>
          <button
            type="button"
            aria-pressed={previewMode === 'source-pdf'}
            onClick={() => setPreviewMode('source-pdf')}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              previewMode === 'source-pdf'
                ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs'
                : 'text-[#57534E] hover:text-[#1C1917]'
            }`}
          >
            Kaynak PDF Provası ({pdfFiles.length})
          </button>
        </div>
      </div>

      <DesignerContextSummary
        fileName={idmlFiles.find((file) => file.fileId === activeReport?.fileId)?.originalName}
        spreadId={activeSpread?.spreadId}
        frameId={selectedFrameId ?? undefined}
        storyId={contextStory?.storyId}
        storyContext={contextStory?.storyContext}
        storyEditSafety={contextStory?.editSafety}
        articleId={supportedArticleId}
        articleTitle={articles.find((article) => article.articleId === supportedArticleId)?.title}
      />

      {/* THREE-COLUMN WORKSPACE (Spec Section 8) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* COLUMN 1: SAYFALAR / SPREADS / STORIES TREE (3 cols) */}
        <div className="xl:col-span-3 min-w-0 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md divide-y divide-[#E7E2D8]">
          <div className="p-3.5 space-y-2">
            <label htmlFor="workspace-idml-select" className="block text-xs font-semibold uppercase tracking-wider text-[#57534E]">
              1. SAYFALAR VE ÖYKÜLER
            </label>
            <select
              id="workspace-idml-select"
              value={resolvedIdmlFileId}
              onChange={(e) => {
                onSelectIdmlFile?.(e.target.value);
                setSelectedSpreadIndex(0);
                setSelectedFrameId(null);
                setSelectedStoryId(null);
                onWorkspaceSelectionChange?.({ fileId: e.target.value });
                setValidationResult(null);
                setComposerConfirmed(false);
                setComposedRecord(null);
                setComposerStatus('idle');
                setComposerMessage('');
                setSelectedCompositionId('');
              }}
              className="w-full px-2.5 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded text-[#1C1917]"
            >
              {idmlFiles.map((f) => (
                <option key={f.fileId} value={f.fileId}>
                  {f.originalName} {f.isSampleData ? '(ÖRNEK)' : ''}
                </option>
              ))}
            </select>
          </div>

          {activeReport && (
            <>
              {/* Spreads List */}
              <div className="p-3.5 space-y-2">
                <div className="text-xs font-semibold text-[#57534E] flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#9A3412]" />
                  <span>Formalar (Spreads: {activeReport.spreads.length})</span>
                </div>
                <div className="space-y-1">
                  {activeReport.spreads.map((sp, idx) => (
                    <button
                      key={sp.spreadId}
                      type="button"
                      onClick={() => {
                        setSelectedSpreadIndex(idx);
                        setSelectedFrameId(null);
                        setSelectedStoryId(null);
                        setPreviewMode('idml-schematic');
                        onWorkspaceSelectionChange?.({ fileId: activeReport.fileId, spreadId: sp.spreadId });
                      }}
                      className={`w-full text-left px-2.5 py-1.5 rounded text-xs font-mono tabular-nums transition-colors ${
                        selectedSpreadIndex === idx
                          ? 'bg-[#1C1917] text-white'
                          : 'hover:bg-[#EBE6DF] text-[#1C1917]'
                      }`}
                    >
                      Forma {sp.spreadId} · Sayfa: {sp.pages.map((p) => p.name).join(', ')} (
                      {sp.textFrameIds.length} metin ç.)
                    </button>
                  ))}
                </div>
              </div>

              {/* Stories List (Active vs Orphan) */}
              <div className="p-3.5 space-y-2">
                <div className="text-xs font-semibold text-[#57534E] flex items-center justify-between">
                  <span>Arşivdeki Öyküler ({activeReport.stories.length})</span>
                  <span className="font-mono text-[11px] text-[#625C56]">Self ID</span>
                </div>
                <div className="space-y-1.5">
                  {activeReport.stories.map((st) => {
                    const isSelected = currentStory?.storyId === st.storyId;
                    return (
                      <button
                        key={st.storyId}
                        type="button"
                        onClick={() => {
                          setSelectedStoryId(st.storyId);
                          setSelectedFrameId(null);
                          setValidationResult(null);
                          const articleId = resolveSupportedWorkspaceArticleId(workspaceSelection?.articleId, activeReport.fileId, st.storyId, plan, activeReport);
                          onWorkspaceSelectionChange?.({ fileId: activeReport.fileId, ...(st.referencedOnSpreadIds[0] ? { spreadId: st.referencedOnSpreadIds[0] } : {}), storyId: st.storyId, ...(articleId ? { articleId } : {}) });
                        }}
                        className={`w-full text-left p-2.5 rounded border text-xs transition-colors ${
                          isSelected
                            ? 'bg-[#F0ECE1] border-[#9A3412]'
                            : 'bg-white border-[#E7E2D8] hover:bg-[#F5F1E8]'
                        }`}
                      >
                        <div className="flex items-center justify-between font-mono tabular-nums">
                          <strong className="text-[#1C1917]">Story Self=&quot;{st.storyId}&quot;</strong>
                          <span className={st.isActive ? 'text-[#137A3B]' : 'text-[#B45309] font-semibold'}>
                            {st.isActive ? 'Aktif' : st.storyContext === 'hidden-only' ? 'Gizli çerçeve' : st.storyContext === 'master-spread-only' ? 'MasterSpread' : 'Yetim (Orphan)'}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#57534E] truncate mt-0.5">
                          {st.storyTitle || st.sampleExcerpt || '(İçerik yok)'}
                        </div>
                        <div className="text-[11px] font-mono text-[#625C56] mt-0.5">
                          Çerçeveler: {st.referencedByFrameIds.join(', ') || 'Yok'}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* COLUMN 2: SAYFA / PROVA CANVAS (5 cols) */}
        <div className={`${previewMode === 'comparison' ? 'xl:col-span-9' : 'xl:col-span-5'} min-w-0 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-4`}>
          {previewMode === 'comparison' ? (
            <EditorialComparisonView mode="comparison" files={files} report={activeReport} selectedPdfFileId={resolvedPdfFileId} onSelectPdf={(fileId) => onSelectPdfFile?.(fileId)}>
              {activeSpread ? <div className="border border-[#D6CEBE] bg-[#EBE6DF] p-4 rounded-md"><div className="mb-2 text-xs font-mono">Forma: {activeSpread.spreadId} · Sayfalar: {activeSpread.pages.map((p) => p.name).join(" – ")}</div><StructuralSpreadCanvas activeSpread={activeSpread} spreadImages={spreadImages} spreadFrames={spreadFrames} selectedFrameId={selectedFrameId} layers={geometryLayers} findings={activeReport?.findings} onSelectFrame={handleSelectFrame} />{activeReport && <StructuralGeometryInspector report={activeReport} spreadId={activeSpread.spreadId} selectedFrameId={selectedFrameId} layers={geometryLayers} onToggleLayer={toggleGeometryLayer} onSelectFrame={handleSelectFrame} />}</div> : <p className="p-12 text-center text-sm">Görüntülenecek IDML formasını bulunamadı.</p>}
            </EditorialComparisonView>
          ) : previewMode === 'source-pdf' ? (
            <div className="space-y-3">
              <div className="p-3 bg-[#EFF6FF] border border-[#BFDBFE] rounded text-xs text-[#1E3A8A] flex items-center justify-between gap-2">
                <div>
                  <strong>KAYNAK PDF PROVASI (Source Proof)</strong> — Kullanıcı/arşiv tarafından yüklenen gerçek PDF belgesi. Tarayıcı tarafından üretilmiş sahte bir prova değildir.
                </div>
                {pdfFiles.length > 1 && (
                  <select
                    aria-label="Kaynak PDF dosyası seçin"
                    value={resolvedPdfFileId}
                    onChange={(e) => onSelectPdfFile?.(e.target.value)}
                    className="px-2 py-1 bg-white border border-[#93C5FD] rounded text-xs"
                  >
                    {pdfFiles.map((pf) => (
                      <option key={pf.fileId} value={pf.fileId}>
                        {pf.originalName}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {!activePdfFile ? (
                <div className="p-12 text-center text-sm text-[#57534E] border border-dashed border-[#D6CEBE] rounded">
                  Henüz yüklenmiş bir kaynak PDF provası yok.
                </div>
              ) : (
                <div className="border border-[#D6CEBE] rounded bg-white overflow-hidden">
                  <object
                    data={`/api/files/${encodeURIComponent(activePdfFile.fileId)}/download?inline=1`}
                    type="application/pdf"
                    className="w-full h-[520px]"
                    aria-label="Kaynak PDF Provası Görüntüleyici"
                  >
                    <div className="p-8 text-center space-y-3 text-xs text-[#44403C]">
                      <p>
                        Tarayıcı gömülü PDF eklentisi devre dışı. Kaynak PDF provasını doğrudan indirebilirsiniz:
                      </p>
                      <a
                        href={`/api/files/${encodeURIComponent(activePdfFile.fileId)}/download`}
                        className="inline-block px-4 py-2 bg-[#1C1917] text-white rounded"
                      >
                        Kaynak PDF Dosyasını İndir ({activePdfFile.originalName})
                      </a>
                    </div>
                  </object>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {/* Explicit Mandatory Label per Rule 2 & Rule 6 */}
              <div className="p-3 bg-[#FEF3C7] border border-[#F59E0B] rounded text-xs text-[#92400E]">
                <strong>YAKLAŞIK YAPISAL IDML ÖNİZLEMESİ (Approximate Structural Preview)</strong> — Bu şema, <code className="font-mono">.idml</code> XML koordinatlarından yeniden oluşturulmuş yaklaşık bir geometri gösterimidir; Adobe InDesign dizgi motoru çıktısı (Generated Proof) değildir.
              </div>

              {!activeSpread ? (
                <div className="p-12 text-center text-sm text-[#57534E]">
                  Görüntülenecek IDML forması bulunamadı.
                </div>
              ) : (
                <div className="border border-[#D6CEBE] bg-[#EBE6DF] p-4 rounded-md">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums text-[#57534E] mb-2">
                    <span>
                      Forma: <strong>{activeSpread.spreadId}</strong> ({activeSpread.filePath})
                    </span>
                    <span>
                      Sayfalar: {activeSpread.pages.map((p) => p.name).join(' – ')}
                    </span>
                  </div>

                  <StructuralSpreadCanvas activeSpread={activeSpread} spreadImages={spreadImages} spreadFrames={spreadFrames} selectedFrameId={selectedFrameId} layers={geometryLayers} findings={activeReport?.findings} onSelectFrame={handleSelectFrame} />
                  {activeReport && <StructuralGeometryInspector report={activeReport} spreadId={activeSpread.spreadId} selectedFrameId={selectedFrameId} layers={geometryLayers} onToggleLayer={toggleGeometryLayer} onSelectFrame={handleSelectFrame} />}

                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#57534E]">
                    <span>
                      Şemadaki herhangi bir metin çerçevesine tıklayarak sağ denetçide bağlı <code className="font-mono">Story</code> nesnesini inceleyebilirsiniz.
                    </span>
                    <span className="font-mono tabular-nums">
                      Yeşil: Aktif TextFrame · Mavi: Görsel · Kırmızı: Kırık ParentStory
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* COLUMN 3: İNCELEME & SEMANTİK DOĞRULAMA (4 cols) */}
        <div className="xl:col-span-4 min-w-0 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-5">
          <div className="border-b border-[#E7E2D8] pb-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E] block">
              3. İNCELEME, DOĞRULAMA VE ÖNERİLER
            </span>
            <h2 className="text-base font-semibold text-[#1C1917] mt-0.5">
              Seçili Öykü / Çerçeve Bağlantı Denetimi
            </h2>
          </div>

          {!currentStory ? (
            <p className="text-xs text-[#57534E]">
              Denetlemek için sol listeden bir öykü veya ortadaki şemadan bir çerçeve seçin.
            </p>
          ) : (
            <div className="space-y-4">
              {/* Story Binding Details */}
              <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-2 text-xs">
                <div className="flex items-center justify-between font-mono tabular-nums">
                  <strong className="text-sm text-[#1C1917]">
                    Story Self=&quot;{currentStory.storyId}&quot;
                  </strong>
                  {currentStory.isActive ? (
                    <span className="text-[#137A3B] font-semibold">AKTİF ÖYKÜ</span>
                  ) : (
                    <span className="text-[#B45309] font-semibold">YETİM ÖYKÜ (ORPHAN)</span>
                  )}
                </div>

                <div className="text-[#57534E] font-mono tabular-nums">
                  Dosya: {currentStory.filePath} · {currentStory.wordCount} kelime ·{' '}
                  {currentStory.paragraphCount} paragraf
                </div>

                <div className="text-[#44403C] font-mono">
                  Görünür Çerçeveler:{' '}
                  <strong>
                    {currentStory.referencedByFrameIds.length > 0
                      ? currentStory.referencedByFrameIds.join(' → ')
                      : 'Hiçbir TextFrame bu öyküyü referans almıyor!'}
                  </strong>
                </div>

                <div className="p-2.5 bg-[#F7F4EE] rounded border border-[#E7E2D8] text-[#292524] leading-relaxed">
                  {currentStory.sampleExcerpt || '(Metin içeriği boş)'}
                </div>
              </div>

              {contextStory && (
                <StoryFlowReviewPanel
                  projectId={projectId}
                  plan={plan}
                  article={articles.find((article) => article.articleId === (workspaceSelection?.articleId ?? supportedArticleId))}
                  sourceFile={idmlFiles.find((file) => file.fileId === activeReport?.fileId)}
                  report={activeReport}
                  storyId={contextStory.storyId}
                />
              )}

              {/* Deterministic EditOperation Semantic Validator Tester (Spec Section 6.4 & 6.5) */}
              <div className="p-4 bg-[#F3EFE6] border border-[#D6CEBE] rounded-md space-y-3 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[#1C1917]">
                  <ShieldCheck className="w-4 h-4 text-[#9A3412]" />
                  <span>Deterministik EditOperation Semantik Doğrulayıcı</span>
                </div>
                <p className="text-[#57534E]">
                  Bu düğme yalnızca salt okunur anlamsal doğrulama ve ön kontrol yapar: belge parmak izini ve öykünün etkin bir çerçeveye bağlı olup olmadığını (<code className="font-mono">Self=&quot;uc29&quot;</code> koruması) denetler. Sunucu kaydındaki kullanıcı onayları ayrı bir süreçtir; yerel uygulamada yerel belgeyi değiştirme şu anda devre dışıdır.
                </p>

                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-[#1C1917] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={bindingConfirmedCheckbox}
                      disabled={!currentStorySafe}
                      onChange={(e) => setBindingConfirmedCheckbox(e.target.checked)}
                    />
                    <span>Bağlantı durumu onaylandı (bindingState: &quot;confirmed&quot;)</span>
                  </label>
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isBusy || !currentStorySafe}
                    onClick={() => void handleTestOperation(currentStory.storyId)}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded transition-colors whitespace-nowrap shrink-0"
                  >
                    Seçili Öyküyü ({currentStory.storyId}) Doğrula
                  </button>

                  {activeReport?.stories.some((s) => s.storyId === 'uc29') &&
                    currentStory.storyId !== 'uc29' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleTestOperation('uc29')}
                        className="px-3 py-1.5 text-xs font-medium text-[#9A3412] bg-white border border-[#9A3412] hover:bg-[#FFEDD5] rounded transition-colors whitespace-nowrap shrink-0"
                      >
                        Yetim Öykü (uc29) Reddi Test Et
                      </button>
                    )}
                </div>

                {validationResult && (
                  <div
                    className={`p-3 rounded border font-mono text-xs ${
                      validationResult.valid
                        ? 'bg-white border-[#16A34A] text-[#137A3B]'
                        : 'bg-white border-[#DC2626] text-[#DC2626]'
                    }`}
                  >
                    {validationResult.text}
                  </div>
                )}
              </div>

              {/* Opt-in AI Assistant Notice */}
              <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#1C1917] flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
                    <span>Yapay Zekâ Mizanpaj Eşleştirme</span>
                  </span>
                  <span className="font-mono text-[11px] text-[#625C56]">
                    {aiAvailable ? 'AI Hazır' : 'Anahtar Yok'}
                  </span>
                </div>
                <p className="text-[#57534E]">
                  Yapay zekâ kaynak metni asla yeniden yazmaz; yalnızca yapısal özet üzerinden kayıtlı arketip adaylarını sıralar.
                </p>
                {articles[0] && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onRequestAISuggestion(articles[0].articleId)}
                    className="min-w-0 w-full px-3 py-1.5 text-left text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-normal break-words"
                  >
                    &quot;{articles[0].title.slice(0, 32)}...&quot; İçin AI Önerisi İste
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      {activeReport && onComposeIssue && plan && <section className="rounded-md border border-[#E7E2D8] bg-white p-4" aria-label="Düzenlenebilir sayı oluşturucu">
        {completedCompositions.length > 0 && <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
          <label htmlFor="reopen-composition" className="text-xs font-semibold text-[#57534E]">Tamamlanmış yapısal sayıyı yeniden aç</label>
          <select id="reopen-composition" className="w-full min-w-0 max-w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]" value={selectedCompositionId || completedCompositions[0]!.compositionId} onChange={(event) => { setSelectedCompositionId(event.target.value); setComposedRecord(null); setComposerStatus('idle'); }}>
            {completedCompositions.map((record) => <option key={record.compositionId} value={record.compositionId}>{record.compositionId} · {record.articles.length} makale · {new Date(record.createdAt).toLocaleString('tr-TR')}</option>)}
          </select>
        </div>}
        <EditableIssueComposerPanel
          projectId={projectId}
          plan={plan}
          idmlSources={nonSampleIdmlSources}
          sourceIdmlFileId={resolvedIdmlFileId}
          onSourceIdmlFileIdChange={handleComposerSourceIdmlChange}
          articles={nonSampleArticles}
          activeStories={activeReport.stories}
          styles={activeReport.styles}
          confirmed={composerConfirmed}
          onConfirmationChange={setComposerConfirmed}
          onCompose={handleCompose}
          status={composerStatus === 'idle' && shownComposition ? 'success' : composerStatus}
          statusMessage={composerMessage || (composerStatus === 'idle' && shownComposition ? `Önceki tamamlanmış kayıt: ${shownComposition.compositionId} · ${shownCompositionArticleCount} makale` : undefined)}
          structuralDownloadUrl={shownComposition?.derivativeArtifactId ? `/api/artifacts/${encodeURIComponent(shownComposition.derivativeArtifactId)}/download` : null}
          qcDownloadUrl={shownComposition?.qcArtifactId ? `/api/artifacts/${encodeURIComponent(shownComposition.qcArtifactId)}/download` : null}
          disabled={isBusy}
        />
      </section>}
    </div>
  );
};
