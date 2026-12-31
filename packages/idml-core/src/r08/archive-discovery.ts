import type { IdmlMarginPreference, IdmlStyleRecord, ZipManifestEntry } from '../../../contracts/src/index.ts';
import {
  scanArchiveXmlDocuments,
  type SafeXmlInput,
  type SafeXmlParser,
  type ValidatedXmlDocument,
} from '../xml-security-gate.ts';
import {
  loadAndValidateZipArchive,
  type ValidatedZipEntry,
  type ZipSecurityLimits,
} from '../zip-reader.ts';
import { isVisibleAttribute, toArray, type AddFindingFn } from './shared.ts';

export interface DiscoveredIdmlArchive {
  readonly entries: Map<string, ValidatedZipEntry>;
  readonly totalUncompressedBytes: number;
  readonly zipManifest: ZipManifestEntry[];
  readonly rawFiles: Map<string, string>;
  readonly validatedXmlDocs: Map<string, ValidatedXmlDocument>;
}

export interface PartialMarginSides {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface ParsedDesignMapResult {
  readonly idmlVersion: string | null;
  readonly layerVisibility: Map<string, boolean>;
  readonly declaredSpreadRefs: readonly string[];
  readonly declaredMasterRefs: readonly string[];
  readonly documentMarginSides: PartialMarginSides | null;
  readonly documentMarginPreference: IdmlMarginPreference | null;
}

function parseMarginSideValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parseMarginPreferenceNode(rawNode: unknown): PartialMarginSides | null {
  const candidates = toArray(rawNode as any);
  const node = candidates.find((entry) => entry && typeof entry === 'object');
  if (!node || typeof node !== 'object') return null;
  const top = parseMarginSideValue((node as Record<string, unknown>)['@_Top']);
  const right = parseMarginSideValue((node as Record<string, unknown>)['@_Right']);
  const bottom = parseMarginSideValue((node as Record<string, unknown>)['@_Bottom']);
  const left = parseMarginSideValue((node as Record<string, unknown>)['@_Left']);
  if (top === undefined && right === undefined && bottom === undefined && left === undefined) {
    return null;
  }
  return { top, right, bottom, left };
}

export function resolveMarginPreference(
  pageMargins: PartialMarginSides | null,
  documentMargins: PartialMarginSides | null,
): IdmlMarginPreference | null {
  const top = pageMargins?.top ?? documentMargins?.top;
  const right = pageMargins?.right ?? documentMargins?.right;
  const bottom = pageMargins?.bottom ?? documentMargins?.bottom;
  const left = pageMargins?.left ?? documentMargins?.left;
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) {
    return null;
  }
  const hasPageOverride =
    pageMargins !== null &&
    (pageMargins.top !== undefined ||
      pageMargins.right !== undefined ||
      pageMargins.bottom !== undefined ||
      pageMargins.left !== undefined);
  return {
    top,
    right,
    bottom,
    left,
    source: hasPageOverride ? 'page' : 'preferences',
  };
}

export interface ParsedIdmlResources {
  readonly styles: IdmlStyleRecord[];
  readonly swatches: string[];
  readonly fonts: string[];
}

export function classifyZipEntry(path: string): ZipManifestEntry['category'] {
  if (path === 'designmap.xml') return 'designmap';
  if (path.startsWith('Stories/')) return 'story';
  if (path.startsWith('Spreads/')) return 'spread';
  if (path.startsWith('MasterSpreads/')) return 'master-spread';
  if (path === 'Resources/Styles.xml') return 'styles';
  if (path === 'Resources/Graphic.xml') return 'graphic';
  if (path === 'Resources/Fonts.xml') return 'fonts';
  if (path === 'Resources/Preferences.xml') return 'preferences';
  if (path.startsWith('META-INF/') || path === 'mimetype') return 'metadata';
  return 'other';
}

export async function discoverIdmlArchive(
  buffer: Buffer,
  limits: ZipSecurityLimits,
): Promise<DiscoveredIdmlArchive> {
  const { entries, totalUncompressedBytes } = await loadAndValidateZipArchive(buffer, limits);

  const zipManifest: ZipManifestEntry[] = [];
  const rawFiles = new Map<string, string>();
  const validatedXmlDocs = scanArchiveXmlDocuments(entries);

  for (const [name, entry] of entries.entries()) {
    zipManifest.push({
      path: name,
      compressedBytes: entry.compressedBytes,
      uncompressedBytes: entry.uncompressedBytes,
      compressionRatio: entry.compressionRatio,
      category: classifyZipEntry(name),
    });

    if (name.toLowerCase().endsWith('.xml')) {
      const doc = validatedXmlDocs.get(name);
      if (doc !== undefined) rawFiles.set(name, doc.text);
    } else if (name === 'mimetype') {
      rawFiles.set(name, entry.buffer.toString('utf8'));
    }
  }

  // Verify required IDML structure
  if (!rawFiles.has('designmap.xml')) {
    throw new Error(
      'GECERSIZ_IDML_ARSIVI: Arşivde "designmap.xml" bulunamadı. Standart bir ZIP veya DOCX dosyası IDML olarak kabul edilemez.',
    );
  }

  return { entries, totalUncompressedBytes, zipManifest, rawFiles, validatedXmlDocs };
}

function collectLayerVisibility(layers: unknown, layerVisibility: Map<string, boolean>): void {
  for (const layer of toArray(layers)) {
    const layerId = typeof (layer as any)?.['@_Self'] === 'string' ? (layer as any)['@_Self'] : undefined;
    if (layerId) layerVisibility.set(layerId, isVisibleAttribute((layer as any)['@_Visible']));
  }
}

function extractDeclaredSrcRefs(nodes: unknown): string[] {
  return toArray(nodes)
    .map((n: any) => n?.['@_src'])
    .filter(Boolean);
}

function reportMissingDesignMapRefs(
  refs: readonly string[],
  rawFiles: ReadonlyMap<string, string>,
  addFinding: AddFindingFn,
): void {
  for (const ref of refs) {
    if (!rawFiles.has(ref)) {
      addFinding(
        'error',
        'MISSING_DESIGNMAP_TARGET',
        `designmap.xml içinde referans verilen "${ref}" paketi arşiv içinde bulunamadı.`,
        ref,
        'designmap.xml',
      );
    }
  }
}

function parseExternalLayerFile(
  ref: string,
  xmlInput: SafeXmlInput,
  xmlParser: SafeXmlParser,
  layerVisibility: Map<string, boolean>,
): void {
  let parsedLayer: any;
  try {
    parsedLayer = xmlParser.parse(xmlInput, ref);
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: "${ref}" ayrıştırılamadı (${(err as Error).message}).`);
  }
  const layerRoot = parsedLayer?.['idPkg:Layer'] ?? parsedLayer;
  collectLayerVisibility(layerRoot?.Layer, layerVisibility);
}

export function parseDesignMapAndLayers(
  rawFiles: ReadonlyMap<string, SafeXmlInput>,
  xmlParser: SafeXmlParser,
  addFinding: AddFindingFn,
): ParsedDesignMapResult {
  let designMapDoc: any;
  try {
    designMapDoc = xmlParser.parse(rawFiles.get('designmap.xml')!, 'designmap.xml');
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: designmap.xml ayrıştırılamadı (${(err as Error).message}).`);
  }

  const docNode = designMapDoc?.Document;
  if (!docNode) {
    throw new Error('GECERSIZ_IDML_DESIGNMAP: designmap.xml kök <Document> öğesi içermiyor.');
  }

  const idmlVersion = typeof docNode['@_DOMVersion'] === 'string' ? docNode['@_DOMVersion'] : null;
  const declaredStoryRefs = extractDeclaredSrcRefs(docNode['idPkg:Story']);
  const declaredSpreadRefs = extractDeclaredSrcRefs(docNode['idPkg:Spread']);
  const declaredMasterRefs = extractDeclaredSrcRefs(docNode['idPkg:MasterSpread']);
  const declaredLayerRefs = extractDeclaredSrcRefs(docNode['idPkg:Layer']);
  const declaredPreferencesRefs = extractDeclaredSrcRefs(docNode['idPkg:Preferences']);

  const layerVisibility = new Map<string, boolean>();
  collectLayerVisibility(docNode.Layer, layerVisibility);

  reportMissingDesignMapRefs(
    [...declaredStoryRefs, ...declaredSpreadRefs, ...declaredMasterRefs, ...declaredLayerRefs],
    rawFiles as ReadonlyMap<string, string>,
    addFinding,
  );

  for (const ref of declaredLayerRefs) {
    const xmlInput = rawFiles.get(ref);
    if (xmlInput) parseExternalLayerFile(ref, xmlInput, xmlParser, layerVisibility);
  }

  let documentMarginSides: PartialMarginSides | null = null;
  const preferencesCandidates = Array.from(
    new Set<string>([...declaredPreferencesRefs, 'Resources/Preferences.xml']),
  );
  for (const prefRef of preferencesCandidates) {
    const prefXml = rawFiles.get(prefRef);
    if (!prefXml) continue;
    let parsedPref: any;
    try {
      parsedPref = xmlParser.parse(prefXml, prefRef);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${prefRef}" ayrıştırılamadı (${(err as Error).message}).`);
    }
    const prefRoot = parsedPref?.['idPkg:Preferences'] ?? parsedPref?.Preferences ?? parsedPref;
    const parsedMargins = parseMarginPreferenceNode(prefRoot?.MarginPreference);
    if (parsedMargins) {
      documentMarginSides = parsedMargins;
      break;
    }
  }
  const documentMarginPreference = resolveMarginPreference(null, documentMarginSides);

  return {
    idmlVersion,
    layerVisibility,
    declaredSpreadRefs,
    declaredMasterRefs,
    documentMarginSides,
    documentMarginPreference,
  };
}

function readXmlPropertyText(prop: any, allowNumber = false): string | null {
  if (typeof prop === 'string') return prop;
  if (allowNumber && typeof prop === 'number') return String(prop);
  return prop?.['#text'] ? String(prop['#text']) : null;
}

function collectStyleGroup(
  groupNode: any,
  spec: { tagName: string; subGroupTag: string; kind: IdmlStyleRecord['kind'] },
  styles: IdmlStyleRecord[],
): void {
  if (!groupNode) return;
  for (const s of toArray(groupNode[spec.tagName])) {
    const styleId = String(s['@_Self'] || '');
    if (!styleId) continue;
    const pointSize = s['@_PointSize'] ? Number(s['@_PointSize']) : null;
    styles.push({
      styleId,
      name: String(s['@_Name'] || styleId),
      kind: spec.kind,
      basedOn: readXmlPropertyText(s.Properties?.BasedOn),
      fontFamily: readXmlPropertyText(s.Properties?.AppliedFont),
      pointSize: Number.isFinite(pointSize) ? pointSize : null,
      leading: readXmlPropertyText(s.Properties?.Leading, true),
    });
  }
  for (const sub of toArray(groupNode[spec.subGroupTag])) {
    collectStyleGroup(sub, spec, styles);
  }
}

function parseStyleResources(
  rawFiles: ReadonlyMap<string, SafeXmlInput>,
  xmlParser: SafeXmlParser,
): IdmlStyleRecord[] {
  const styles: IdmlStyleRecord[] = [];
  const xmlText = rawFiles.get('Resources/Styles.xml');
  if (!xmlText) return styles;
  try {
    const stylesDoc = xmlParser.parse<any>(xmlText, 'Resources/Styles.xml');
    const root = stylesDoc['idPkg:Styles'] || stylesDoc;
    collectStyleGroup(root.RootParagraphStyleGroup, { tagName: 'ParagraphStyle', subGroupTag: 'ParagraphStyleGroup', kind: 'paragraph' }, styles);
    collectStyleGroup(root.RootCharacterStyleGroup, { tagName: 'CharacterStyle', subGroupTag: 'CharacterStyleGroup', kind: 'character' }, styles);
    collectStyleGroup(root.RootObjectStyleGroup, { tagName: 'ObjectStyle', subGroupTag: 'ObjectStyleGroup', kind: 'object' }, styles);
    collectStyleGroup(root.RootTableStyleGroup, { tagName: 'TableStyle', subGroupTag: 'TableStyleGroup', kind: 'table' }, styles);
  } catch {
    // Non-fatal style parse warning
  }
  return styles;
}

function parseGraphicSwatches(
  rawFiles: ReadonlyMap<string, SafeXmlInput>,
  xmlParser: SafeXmlParser,
): string[] {
  const swatches: string[] = [];
  const xmlText = rawFiles.get('Resources/Graphic.xml');
  if (!xmlText) return swatches;
  try {
    const graphicDoc = xmlParser.parse<any>(xmlText, 'Resources/Graphic.xml');
    const root = graphicDoc['idPkg:Graphic'] || graphicDoc;
    for (const c of toArray(root.Color)) {
      if (c['@_Self'] || c['@_Name']) {
        swatches.push(String(c['@_Name'] || c['@_Self']));
      }
    }
  } catch {
    // Ignore optional graphic parse errors
  }
  return swatches;
}

function parseFontFamilies(
  rawFiles: ReadonlyMap<string, SafeXmlInput>,
  xmlParser: SafeXmlParser,
): string[] {
  const fonts: string[] = [];
  const xmlText = rawFiles.get('Resources/Fonts.xml');
  if (!xmlText) return fonts;
  try {
    const fontsDoc = xmlParser.parse<any>(xmlText, 'Resources/Fonts.xml');
    const root = fontsDoc['idPkg:Fonts'] || fontsDoc;
    for (const ff of toArray(root.FontFamily)) {
      if (ff['@_Name']) {
        fonts.push(String(ff['@_Name']));
      }
    }
  } catch {
    // Ignore optional font parse errors
  }
  return fonts;
}

export function parseIdmlResources(
  rawFiles: ReadonlyMap<string, SafeXmlInput>,
  xmlParser: SafeXmlParser,
): ParsedIdmlResources {
  return {
    styles: parseStyleResources(rawFiles, xmlParser),
    swatches: parseGraphicSwatches(rawFiles, xmlParser),
    fonts: parseFontFamilies(rawFiles, xmlParser),
  };
}
