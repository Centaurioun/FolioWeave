import type { IdmlStyleRecord, ZipManifestEntry } from '../../../contracts/src/index.ts';
import {
  scanArchiveXmlDocuments,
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
  readonly validatedXmlDocs: Map<string, ValidatedXmlDocument>;
}

export interface ParsedDesignMapResult {
  readonly idmlVersion: string | null;
  readonly layerVisibility: Map<string, boolean>;
  readonly declaredSpreadRefs: readonly string[];
  readonly declaredMasterRefs: readonly string[];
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
  const validatedXmlDocs = scanArchiveXmlDocuments(entries);

  for (const [name, entry] of entries.entries()) {
    zipManifest.push({
      path: name,
      compressedBytes: entry.compressedBytes,
      uncompressedBytes: entry.uncompressedBytes,
      compressionRatio: entry.compressionRatio,
      category: classifyZipEntry(name),
    });
  }

  // Verify required IDML structure
  if (!validatedXmlDocs.has('designmap.xml')) {
    throw new Error(
      'GECERSIZ_IDML_ARSIVI: Arşivde "designmap.xml" bulunamadı. Standart bir ZIP veya DOCX dosyası IDML olarak kabul edilemez.',
    );
  }

  return { entries, totalUncompressedBytes, zipManifest, validatedXmlDocs };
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
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  addFinding: AddFindingFn,
): void {
  for (const ref of refs) {
    if (!validatedXmlDocs.has(ref)) {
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
  xmlDoc: ValidatedXmlDocument,
  xmlParser: SafeXmlParser,
  layerVisibility: Map<string, boolean>,
): void {
  let parsedLayer: any;
  try {
    parsedLayer = xmlParser.parse(xmlDoc, ref);
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: "${ref}" ayrıştırılamadı (${(err as Error).message}).`);
  }
  const layerRoot = parsedLayer?.['idPkg:Layer'] ?? parsedLayer;
  collectLayerVisibility(layerRoot?.Layer, layerVisibility);
}

export function parseDesignMapAndLayers(
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
  addFinding: AddFindingFn,
): ParsedDesignMapResult {
  let designMapDoc: any;
  try {
    designMapDoc = xmlParser.parse(validatedXmlDocs.get('designmap.xml')!, 'designmap.xml');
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

  const layerVisibility = new Map<string, boolean>();
  collectLayerVisibility(docNode.Layer, layerVisibility);

  reportMissingDesignMapRefs(
    [...declaredStoryRefs, ...declaredSpreadRefs, ...declaredMasterRefs, ...declaredLayerRefs],
    validatedXmlDocs,
    addFinding,
  );

  for (const ref of declaredLayerRefs) {
    const xmlDoc = validatedXmlDocs.get(ref);
    if (xmlDoc) parseExternalLayerFile(ref, xmlDoc, xmlParser, layerVisibility);
  }

  return { idmlVersion, layerVisibility, declaredSpreadRefs, declaredMasterRefs };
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
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
): IdmlStyleRecord[] {
  const styles: IdmlStyleRecord[] = [];
  const xmlDoc = validatedXmlDocs.get('Resources/Styles.xml');
  if (!xmlDoc) return styles;
  try {
    const stylesDoc = xmlParser.parse<any>(xmlDoc, 'Resources/Styles.xml');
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
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
): string[] {
  const swatches: string[] = [];
  const xmlDoc = validatedXmlDocs.get('Resources/Graphic.xml');
  if (!xmlDoc) return swatches;
  try {
    const graphicDoc = xmlParser.parse<any>(xmlDoc, 'Resources/Graphic.xml');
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
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
): string[] {
  const fonts: string[] = [];
  const xmlDoc = validatedXmlDocs.get('Resources/Fonts.xml');
  if (!xmlDoc) return fonts;
  try {
    const fontsDoc = xmlParser.parse<any>(xmlDoc, 'Resources/Fonts.xml');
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
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
): ParsedIdmlResources {
  return {
    styles: parseStyleResources(validatedXmlDocs, xmlParser),
    swatches: parseGraphicSwatches(validatedXmlDocs, xmlParser),
    fonts: parseFontFamilies(validatedXmlDocs, xmlParser),
  };
}
