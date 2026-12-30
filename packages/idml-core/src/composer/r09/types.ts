import type { IdmlInspectionReport } from '../../../../contracts/src/index.ts';
import type { OverflowLayoutBinding } from '../../../../story-flow/src/overflow-layout.ts';
import type {
  ComposeIdmlCharacterRun,
  ComposeIdmlParagraph,
} from '../index.ts';

export type GeometricBoundsTuple = readonly [top: number, left: number, bottom: number, right: number];

export interface MultiFrameSlotSpec {
  /** Unique `Self` ID for the TextFrame element. */
  frameId: string;
  /** Owning Spread `Self` ID (existing or new). */
  spreadId: string;
  /** Owning Page `Self` ID (existing or new). */
  pageId: string;
  /** Page label/number (required for newly created Page elements). */
  pageName?: string;
  /** IDML bounds `[top, left, bottom, right]` in points (required for new frames). */
  geometricBounds?: GeometricBoundsTuple;
  /** Optional Page bounds `[top, left, bottom, right]` (required for new pages). */
  pageBounds?: GeometricBoundsTuple;
  /** Optional IDML ItemTransform string (defaults to `"1 0 0 1 0 0"`). */
  itemTransform?: string;
  /** Optional human-readable Name attribute for new TextFrame elements. */
  name?: string;
  /** Optional column count for TextFramePreference (default 1). */
  columnCount?: number;
}

export interface AllocateMultiFrameSlotsInput {
  report: IdmlInspectionReport;
  /** Existing ordered frame IDs to keep at the head of the chain (optional). */
  existingFrameIds?: readonly string[];
  /** Number of new continuation frames to allocate. */
  newFrameCount: number;
  /** Spread ID prefix for newly created spreads (default `'fw_spread'`). */
  spreadIdPrefix?: string;
  /** Page ID prefix for newly created pages (default `'fw_page'`). */
  pageIdPrefix?: string;
  /** Frame ID prefix for newly created frames (default `'fw_frame'`). */
  frameIdPrefix?: string;
  /** Template page size & frame bounds used for each generated continuation page/frame. */
  templatePageBounds: GeometricBoundsTuple;
  templateFrameBounds: GeometricBoundsTuple;
  /** Starting page number label for generated pages (default: max numeric page name + 1). */
  startPageNumber?: number;
  /** Number of columns per generated frame (default 1). */
  columnCount?: number;
  /** Whether each generated frame lives on its own new spread/page (default true). */
  oneFramePerNewSpread?: boolean;
}

export interface ComposeMultiFrameIdmlRequest {
  source: Buffer;
  storyId: string;
  paragraphs: Array<string | ComposeIdmlParagraph>;
  paragraphStyleId?: string;
  characterStyleId?: string;
  /** Ordered chain of frames (existing and/or new) for `storyId`. */
  frames: MultiFrameSlotSpec[];
  /**
   * Explicit opt-in required to rewrite geometricBounds/PathGeometry/ItemTransform
   * on an existing TextFrame. Defaults to false (existing frames are link-only).
   */
  allowExistingFrameGeometryRewrite?: boolean;
}

export interface ComposeMultiFrameIdmlResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  orderedFrameIds: string[];
  pageIds: string[];
  spreadIds: string[];
  addedSpreadPaths: string[];
  modifiedPaths: string[];
  extractedParagraphs: Array<{
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
  }>;
  extractedText: string;
  extractedTextSha256: string;
  storyFlowStatus: 'verified-structural-chain';
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface OverflowLayoutExpectedBinding {
  expectedStoryId?: string;
  expectedSourceTextHash?: string;
  expectedPlanRevision?: number;
  expectedSourceDocumentSha256?: string;
  expectedFrameAssignmentsHash?: string;
}

export interface ReconstructedOverflowBlock {
  sourceBlockId: string;
  orderIndex: number;
  role: string;
  text: string;
}

export interface ComposeFromOverflowLayoutOptions extends OverflowLayoutExpectedBinding {
  /** Default paragraph style ID applied to reconstructed blocks when `paragraphs` / `resolveBlockStyle` omit it. */
  paragraphStyleId?: string;
  /** Optional default character style ID. */
  characterStyleId?: string;
  /** Optional explicit paragraph style mappings; text MUST match solver output identically or fail closed. */
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Optional caller assertions — any conflict with the solver result fails closed. */
  storyId?: string;
  orderedFrameIds?: string[];
  targetFrameSpecs?: MultiFrameSlotSpec[];
  /** Optional per-block style selector when `paragraphs` is omitted. */
  resolveBlockStyle?: (block: ReconstructedOverflowBlock) => {
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns?: ComposeIdmlCharacterRun[];
  };
  /**
   * Explicit opt-in required to rewrite geometry on existing (non-generated) frames.
   * Defaults to false so existing frames receive link-only updates (PreviousTextFrame/NextTextFrame).
   */
  allowExistingFrameGeometryRewrite?: boolean;
}

export interface ComposeMultiFrameFromOverflowLayoutResult extends ComposeMultiFrameIdmlResult {
  binding: OverflowLayoutBinding;
}

export type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

export interface NativeFrameGeometry {
  geometricBounds: GeometricBoundsTuple;
  itemTransform: string;
  pathBounds: GeometricBoundsTuple;
  width: number;
  height: number;
}

export interface SpreadFrameUpdate {
  frameId: string;
  prevFrameId: string;
  nextFrameId: string;
  geometry: NativeFrameGeometry | null;
}

export interface SpreadMutation {
  spreadId: string;
  existingPath: string | null;
  updates: SpreadFrameUpdate[];
  newPages: Map<string, OrderedXmlNode>;
  newFrames: OrderedXmlNode[];
}
