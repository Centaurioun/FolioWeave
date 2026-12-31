import crypto from 'node:crypto';
import type {
  ContentLedgerMedia,
  ContentLedgerUnsupportedEntry,
} from './content-ledger.ts';
import { classifyRunProperty, type RunPropertyDecision } from './ooxml-property-policy.ts';
import type { DocxFidelityRunFormattingHints } from './compiler/ir-types.ts';
import {
  getAttr as attr,
  getChildren as children,
  getTagName as tag,
  IMAGE_RELATIONSHIP_TYPE,
  isTag as is,
  isTogglePropertyOn as isOn,
  resolvePartTarget,
  type ArchiveEntries,
  type OrderedXmlNode as XmlNode,
  type RelationshipMap,
} from './ooxml-traversal.ts';

export type InlineStyle = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  characterStyle: string | null;
};

export interface MediaReferenceMeta {
  relationshipId: string;
  altText: string | null;
  objectTitle: string | null;
  objectName: string | null;
}

export interface RunPropertyTarget {
  sourcePath: string;
  unsupportedAll: ContentLedgerUnsupportedEntry[];
  localUnsupported: string[];
}

function digest(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function markLedgerConstruct(
  sourcePath: string,
  construct: string,
  disposition: 'review-required' | 'unsupported',
  all: ContentLedgerUnsupportedEntry[],
  local: string[],
  evidenceText: string | null = null,
): void {
  local.push(construct);
  if (!all.some((item) => item.sourcePath === sourcePath && item.construct === construct)) {
    all.push({ sourcePath, construct, disposition, evidenceText });
  }
}

const TOGGLE_HINT_TAGS: ReadonlyArray<{ local: string; key: 'smallCaps' | 'allCaps' | 'rtl' | 'complexScript' }> = [
  { local: 'smallCaps', key: 'smallCaps' },
  { local: 'caps', key: 'allCaps' },
  { local: 'rtl', key: 'rtl' },
  { local: 'cs', key: 'complexScript' },
];

function parsePositiveHalfPoints(prop: XmlNode): number | null {
  const raw = attr(prop, 'val');
  if (!raw || !/^\d+$/.test(raw)) return null;
  const halfPts = Number(raw);
  return Number.isSafeInteger(halfPts) && halfPts > 0 ? halfPts : null;
}

const STRING_HINT_HANDLERS: Readonly<Record<string, (prop: XmlNode, hints: DocxFidelityRunFormattingHints) => void>> = {
  vertAlign: (prop, hints) => {
    const val = attr(prop, 'val');
    if (val === 'superscript' || val === 'subscript' || val === 'baseline') hints.vertAlign = val;
  },
  color: (prop, hints) => {
    const val = attr(prop, 'val');
    if (val) hints.color = val;
  },
  highlight: (prop, hints) => {
    const val = attr(prop, 'val');
    if (val) hints.highlight = val;
  },
  rFonts: (prop, hints) => {
    const font = attr(prop, 'ascii') ?? attr(prop, 'hAnsi') ?? attr(prop, 'cs');
    if (font) hints.fontHint = font;
  },
  sz: (prop, hints) => {
    const halfPts = parsePositiveHalfPoints(prop);
    if (halfPts !== null) hints.fontSizeHalfPoints = halfPts;
  },
};

function applyHintProperty(prop: XmlNode, hints: DocxFidelityRunFormattingHints): void {
  for (const entry of TOGGLE_HINT_TAGS) {
    if (is(prop, entry.local)) {
      if (isOn(prop)) hints[entry.key] = true;
      return;
    }
  }
  const local = (tag(prop) ?? '').split(':').pop() ?? '';
  STRING_HINT_HANDLERS[local]?.(prop, hints);
}

const RUN_TOGGLE_BY_DECISION: Readonly<
  Partial<
    Record<
      RunPropertyDecision['kind'],
      { styleKey: 'bold' | 'italic' | 'underline'; label: 'bold' | 'italic' | 'underline' }
    >
  >
> = {
  bold: { styleKey: 'bold', label: 'bold' },
  italic: { styleKey: 'italic', label: 'italic' },
  underline: { styleKey: 'underline', label: 'underline' },
};

interface RunPropertyInspectContext {
  runStyle: InlineStyle;
  hints: DocxFidelityRunFormattingHints;
  explicitOffToggles: string[];
  target: RunPropertyTarget;
}

function inspectSingleRunProperty(prop: XmlNode, ctx: RunPropertyInspectContext): void {
  const decision = classifyRunProperty(prop, 'run');
  const toggle = RUN_TOGGLE_BY_DECISION[decision.kind];
  if (toggle) {
    const enabled = isOn(prop);
    ctx.runStyle[toggle.styleKey] = enabled;
    if (!enabled) ctx.explicitOffToggles.push(toggle.label);
    return;
  }
  if (decision.kind === 'character-style') {
    ctx.runStyle.characterStyle = attr(prop, 'val');
    return;
  }
  applyHintProperty(prop, ctx.hints);
  if (decision.kind !== 'review-required') return;
  markLedgerConstruct(
    ctx.target.sourcePath,
    decision.ledgerConstruct,
    'review-required',
    ctx.target.unsupportedAll,
    ctx.target.localUnsupported,
  );
}

function collectRunPropertyNodes(runNode: XmlNode): XmlNode[] {
  return children(runNode)
    .filter((item) => is(item, 'rPr'))
    .flatMap(children)
    .filter((prop) => !('#text' in prop));
}

export function applyRunProperties(
  runNode: XmlNode,
  baseStyle: InlineStyle,
  target: RunPropertyTarget,
): { runStyle: InlineStyle; hints?: DocxFidelityRunFormattingHints } {
  const runStyle: InlineStyle = { ...baseStyle };
  const hints: DocxFidelityRunFormattingHints = {};
  const explicitOffToggles: string[] = [];
  const ctx: RunPropertyInspectContext = { runStyle, hints, explicitOffToggles, target };

  for (const prop of collectRunPropertyNodes(runNode)) {
    inspectSingleRunProperty(prop, ctx);
  }
  if (explicitOffToggles.length > 0) {
    markLedgerConstruct(
      target.sourcePath,
      `run-formatting-explicit-off-toggle:${[...new Set(explicitOffToggles)].sort().join(',')}`,
      'review-required',
      target.unsupportedAll,
      target.localUnsupported,
    );
  }
  return { runStyle, hints: Object.keys(hints).length > 0 ? hints : undefined };
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

function resolveLocalMediaTarget(
  rels: RelationshipMap,
  relationshipId: string,
  sourcePart: string,
): string | null {
  const rel = rels.get(relationshipId);
  if (!rel || rel.type !== IMAGE_RELATIONSHIP_TYPE || rel.external || rel.ambiguous) return null;
  return resolvePartTarget(sourcePart, rel.target);
}

function detectCaptionCandidate(text: string, styleName: string | null): string | null {
  const isCaptionStyle = Boolean(styleName?.toLowerCase().includes('caption'));
  const hasCaptionPrefix = /^(?:şekil|görsel|fotoğraf|figure|fig\.)\s*\d+/iu.test(text.trim());
  return isCaptionStyle || hasCaptionPrefix ? text : null;
}

function extractOptionalMediaMeta(mediaRef: MediaReferenceMeta): {
  altText?: string;
  objectTitle?: string;
  objectName?: string;
} {
  return {
    ...(mediaRef.altText ? { altText: mediaRef.altText } : {}),
    ...(mediaRef.objectTitle ? { objectTitle: mediaRef.objectTitle } : {}),
    ...(mediaRef.objectName ? { objectName: mediaRef.objectName } : {}),
  };
}

export function describeLedgerMedia(input: {
  mediaRef: MediaReferenceMeta;
  sourcePart: string;
  text: string;
  styleName: string | null;
  rels: RelationshipMap;
  entries: ArchiveEntries;
}): ContentLedgerMedia {
  const { mediaRef, sourcePart, text, styleName, rels, entries } = input;
  const target = resolveLocalMediaTarget(rels, mediaRef.relationshipId, sourcePart);
  const asset = target ? entries.get(target) : undefined;
  const ext = target?.split('.').pop()?.toLowerCase() ?? '';
  return {
    relationshipId: mediaRef.relationshipId,
    target,
    sha256: asset ? digest(asset.buffer) : null,
    byteLength: asset?.buffer.length ?? null,
    contentType: IMAGE_MIME_BY_EXT[ext] ?? null,
    captionText: detectCaptionCandidate(text, styleName),
    ...extractOptionalMediaMeta(mediaRef),
  };
}
