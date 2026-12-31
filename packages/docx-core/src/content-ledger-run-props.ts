import crypto from 'node:crypto';
import type {
  ContentLedgerMedia,
  ContentLedgerUnsupportedEntry,
} from './content-ledger.ts';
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
    const raw = attr(prop, 'val');
    const halfPts = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (Number.isSafeInteger(halfPts) && halfPts > 0) hints.fontSizeHalfPoints = halfPts;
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

function inspectSingleRunProperty(
  prop: XmlNode,
  runStyle: InlineStyle,
  hints: DocxFidelityRunFormattingHints,
  explicitOffToggles: string[],
  target: RunPropertyTarget,
): void {
  if (is(prop, 'b')) {
    runStyle.bold = isOn(prop);
    if (!runStyle.bold) explicitOffToggles.push('bold');
    return;
  }
  if (is(prop, 'i')) {
    runStyle.italic = isOn(prop);
    if (!runStyle.italic) explicitOffToggles.push('italic');
    return;
  }
  if (is(prop, 'u')) {
    runStyle.underline = isOn(prop);
    if (!runStyle.underline) explicitOffToggles.push('underline');
    return;
  }
  if (is(prop, 'rStyle')) {
    runStyle.characterStyle = attr(prop, 'val');
    return;
  }
  applyHintProperty(prop, hints);
  markLedgerConstruct(
    target.sourcePath,
    `run-property:${tag(prop) ?? 'unknown'}`,
    'review-required',
    target.unsupportedAll,
    target.localUnsupported,
  );
}

export function applyRunProperties(
  runNode: XmlNode,
  baseStyle: InlineStyle,
  target: RunPropertyTarget,
): { runStyle: InlineStyle; hints?: DocxFidelityRunFormattingHints } {
  const runStyle: InlineStyle = { ...baseStyle };
  const hints: DocxFidelityRunFormattingHints = {};
  const explicitOffToggles: string[] = [];

  for (const item of children(runNode)) {
    if (!is(item, 'rPr')) continue;
    for (const prop of children(item)) {
      if ('#text' in prop) continue;
      inspectSingleRunProperty(prop, runStyle, hints, explicitOffToggles, target);
    }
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

export function describeLedgerMedia(input: {
  mediaRef: MediaReferenceMeta;
  sourcePart: string;
  text: string;
  styleName: string | null;
  rels: RelationshipMap;
  entries: ArchiveEntries;
}): ContentLedgerMedia {
  const { mediaRef, sourcePart, text, styleName, rels, entries } = input;
  const rel = rels.get(mediaRef.relationshipId);
  const isLocalImage = Boolean(rel && rel.type === IMAGE_RELATIONSHIP_TYPE && !rel.external && !rel.ambiguous);
  const target = isLocalImage ? resolvePartTarget(sourcePart, rel!.target) : null;
  const asset = target ? entries.get(target) : undefined;
  const ext = target?.split('.').pop()?.toLowerCase() ?? '';
  const hasCaption =
    styleName?.toLowerCase().includes('caption') ||
    /^(?:şekil|görsel|fotoğraf|figure|fig\.)\s*\d+/iu.test(text.trim());
  return {
    relationshipId: mediaRef.relationshipId,
    target,
    sha256: asset ? digest(asset.buffer) : null,
    byteLength: asset?.buffer.length ?? null,
    contentType: IMAGE_MIME_BY_EXT[ext] ?? null,
    captionText: hasCaption ? text : null,
    ...(mediaRef.altText ? { altText: mediaRef.altText } : {}),
    ...(mediaRef.objectTitle ? { objectTitle: mediaRef.objectTitle } : {}),
    ...(mediaRef.objectName ? { objectName: mediaRef.objectName } : {}),
  };
}
