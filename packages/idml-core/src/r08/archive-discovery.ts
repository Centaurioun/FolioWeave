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
  limits: ZipSecurityLimits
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
      'GECERSIZ_IDML_ARSIVI: Arşivde "designmap.xml" bulunamadı. Standart bir ZIP veya DOCX dosyası IDML olarak kabul edilemez.'
    );
  }

  return { entries, totalUncompressedBytes, zipManifest, validatedXmlDocs };
}

export function parseDesignMapAndLayers(
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser,
  addFinding: AddFindingFn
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

  const declaredStoryRefs = toArray(docNode['idPkg:Story']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredSpreadRefs = toArray(docNode['idPkg:Spread']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredMasterRefs = toArray(docNode['idPkg:MasterSpread']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredLayerRefs = toArray(docNode['idPkg:Layer']).map((n: any) => n?.['@_src']).filter(Boolean);

  const layerVisibility = new Map<string, boolean>();
  for (const layer of toArray(docNode.Layer)) {
    const layerId = typeof layer?.['@_Self'] === 'string' ? layer['@_Self'] : undefined;
    if (layerId) layerVisibility.set(layerId, isVisibleAttribute(layer['@_Visible']));
  }

  for (const ref of [...declaredStoryRefs, ...declaredSpreadRefs, ...declaredMasterRefs, ...declaredLayerRefs]) {
    if (!validatedXmlDocs.has(ref)) {
      addFinding(
        'error',
        'MISSING_DESIGNMAP_TARGET',
        `designmap.xml içinde referans verilen "${ref}" paketi arşiv içinde bulunamadı.`,
        ref,
        'designmap.xml'
      );
    }
  }

  for (const ref of declaredLayerRefs) {
    const xmlDoc = validatedXmlDocs.get(ref);
    if (!xmlDoc) continue;
    let parsedLayer: any;
    try {
      parsedLayer = xmlParser.parse(xmlDoc, ref);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${ref}" ayrıştırılamadı (${(err as Error).message}).`);
    }
    const layerRoot = parsedLayer?.['idPkg:Layer'] ?? parsedLayer;
    for (const layer of toArray(layerRoot?.Layer)) {
      const layerId = typeof layer?.['@_Self'] === 'string' ? layer['@_Self'] : undefined;
      if (layerId) layerVisibility.set(layerId, isVisibleAttribute(layer['@_Visible']));
    }
  }

  return { idmlVersion, layerVisibility };
}

function collectStyleGroup(
  groupNode: any,
  tagName: string,
  subGroupTag: string,
  kind: IdmlStyleRecord['kind'],
  styles: IdmlStyleRecord[]
): void {
  if (!groupNode) return;
  const direct = toArray(groupNode[tagName]);
  for (const s of direct) {
    const styleId = String(s['@_Self'] || '');
    if (!styleId) continue;
    const fontProp = s.Properties?.AppliedFont;
    const fontFamily =
      typeof fontProp === 'string'
        ? fontProp
        : fontProp?.['#text']
        ? String(fontProp['#text'])
        : null;
    const pointSize = s['@_PointSize'] ? Number(s['@_PointSize']) : null;
    const leadingProp = s.Properties?.Leading;
    const leading =
      typeof leadingProp === 'string' || typeof leadingProp === 'number'
        ? String(leadingProp)
        : leadingProp?.['#text']
        ? String(leadingProp['#text'])
        : null;
    const basedOnProp = s.Properties?.BasedOn;
    const basedOn =
      typeof basedOnProp === 'string'
        ? basedOnProp
        : basedOnProp?.['#text']
        ? String(basedOnProp['#text'])
        : null;

    styles.push({
      styleId,
      name: String(s['@_Name'] || styleId),
      kind,
      basedOn,
      fontFamily,
      pointSize: Number.isFinite(pointSize) ? pointSize : null,
      leading,
    });
  }
  for (const sub of toArray(groupNode[subGroupTag])) {
    collectStyleGroup(sub, tagName, subGroupTag, kind, styles);
  }
}

export function parseIdmlResources(
  validatedXmlDocs: ReadonlyMap<string, ValidatedXmlDocument>,
  xmlParser: SafeXmlParser
): ParsedIdmlResources {
  // Parse Resources/Styles.xml (including nested style groups)
  const styles: IdmlStyleRecord[] = [];
  if (validatedXmlDocs.has('Resources/Styles.xml')) {
    try {
      const stylesDoc = xmlParser.parse<any>(validatedXmlDocs.get('Resources/Styles.xml')!, 'Resources/Styles.xml');
      const root = stylesDoc['idPkg:Styles'] || stylesDoc;
      collectStyleGroup(root.RootParagraphStyleGroup, 'ParagraphStyle', 'ParagraphStyleGroup', 'paragraph', styles);
      collectStyleGroup(root.RootCharacterStyleGroup, 'CharacterStyle', 'CharacterStyleGroup', 'character', styles);
      collectStyleGroup(root.RootObjectStyleGroup, 'ObjectStyle', 'ObjectStyleGroup', 'object', styles);
      collectStyleGroup(root.RootTableStyleGroup, 'TableStyle', 'TableStyleGroup', 'table', styles);
    } catch {
      // Non-fatal style parse warning
    }
  }

  // Parse Resources/Graphic.xml for swatches
  const swatches: string[] = [];
  if (validatedXmlDocs.has('Resources/Graphic.xml')) {
    try {
      const graphicDoc = xmlParser.parse<any>(validatedXmlDocs.get('Resources/Graphic.xml')!, 'Resources/Graphic.xml');
      const root = graphicDoc['idPkg:Graphic'] || graphicDoc;
      for (const c of toArray(root.Color)) {
        if (c['@_Self'] || c['@_Name']) {
          swatches.push(String(c['@_Name'] || c['@_Self']));
        }
      }
    } catch {
      // Ignore optional graphic parse errors
    }
  }

  // Parse Resources/Fonts.xml for font families
  const fonts: string[] = [];
  if (validatedXmlDocs.has('Resources/Fonts.xml')) {
    try {
      const fontsDoc = xmlParser.parse<any>(validatedXmlDocs.get('Resources/Fonts.xml')!, 'Resources/Fonts.xml');
      const root = fontsDoc['idPkg:Fonts'] || fontsDoc;
      for (const ff of toArray(root.FontFamily)) {
        if (ff['@_Name']) {
          fonts.push(String(ff['@_Name']));
        }
      }
    } catch {
      // Ignore optional font parse errors
    }
  }

  return { styles, swatches, fonts };
}
