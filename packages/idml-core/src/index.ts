import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  IdmlImageFrameRecord,
  IdmlInspectionReport,
  IdmlInspectionReportSchema,
  IdmlSpreadRecord,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  IdmlValidationFinding,
  SCHEMA_VERSION,
  ZipManifestEntry,
} from '../../contracts/src/index.ts';

export interface IdmlParseOptions {
  fileId: string;
  fileName: string;
  isSampleData?: boolean;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
}

const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB
const DEFAULT_MAX_ENTRIES = 1500;
const DEFAULT_MAX_COMPRESSION_RATIO = 120;

function toArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

export function isUnsafeArchivePath(entryPath: string): boolean {
  if (!entryPath || entryPath.includes('\0')) return true;
  if (entryPath.startsWith('/') || entryPath.startsWith('\\')) return true;
  if (entryPath.includes('\\')) return true;
  const segments = entryPath.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') return true;
  }
  return false;
}

export function assertXmlSafeNoEntities(xmlText: string, entryPath: string): void {
  const upper = xmlText.slice(0, 8192).toUpperCase();
  if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
    throw new Error(
      `GUVENLIK_IHLALI_XXE: "${entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi.`
    );
  }
}

function classifyZipEntry(path: string): ZipManifestEntry['category'] {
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

function parseBoundsAttribute(rawBounds: unknown): {
  top: number;
  left: number;
  bottom: number;
  right: number;
} | null {
  if (typeof rawBounds !== 'string') return null;
  const parts = rawBounds
    .trim()
    .split(/\s+/)
    .map((n) => Number(n));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return { top: parts[0], left: parts[1], bottom: parts[2], right: parts[3] };
  }
  return null;
}

function extractBoundsFromGeometry(node: Record<string, any>): {
  top: number;
  left: number;
  bottom: number;
  right: number;
} | null {
  if (node['@_GeometricBounds']) {
    const direct = parseBoundsAttribute(node['@_GeometricBounds']);
    if (direct) return direct;
  }
  // Try PathGeometry -> GeometryPathType -> PathPointArray -> PathPointType
  const pathGeom = node.Properties?.PathGeometry?.GeometryPathType;
  const geomTypes = toArray(pathGeom);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const gt of geomTypes) {
    const points = toArray(gt?.PathPointArray?.PathPointType);
    for (const pt of points) {
      const anchor = pt?.['@_Anchor'];
      if (typeof anchor === 'string') {
        const [xStr, yStr] = anchor.trim().split(/\s+/);
        const x = Number(xStr);
        const y = Number(yStr);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          xs.push(x);
          ys.push(y);
        }
      }
    }
  }
  if (xs.length >= 2 && ys.length >= 2) {
    return {
      top: Math.min(...ys),
      left: Math.min(...xs),
      bottom: Math.max(...ys),
      right: Math.max(...xs),
    };
  }
  return null;
}

function extractTextFromContentNode(contentNode: unknown): string {
  if (contentNode === undefined || contentNode === null) return '';
  if (typeof contentNode === 'string' || typeof contentNode === 'number') {
    return String(contentNode);
  }
  if (Array.isArray(contentNode)) {
    return contentNode.map(extractTextFromContentNode).join('');
  }
  if (typeof contentNode === 'object') {
    const obj = contentNode as Record<string, unknown>;
    if ('#text' in obj) {
      return String(obj['#text'] ?? '');
    }
  }
  return '';
}

export async function inspectIdmlBuffer(
  buffer: Buffer,
  options: IdmlParseOptions
): Promise<IdmlInspectionReport> {
  const maxCompressed = options.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
  const maxUncompressed = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxRatio = options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;

  if (buffer.byteLength > maxCompressed) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: IDML arşiv boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${maxCompressed} bayt) aşıyor.`
    );
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  } catch (err) {
    throw new Error(
      `BOZUK_ZIP_ARSIVI: Dosya geçerli bir ZIP/IDML paketi olarak açılamadı (${(err as Error).message}).`
    );
  }

  const entryNames = Object.keys(zip.files);
  if (entryNames.length === 0) {
    throw new Error('BOS_ARSIV: ZIP arşivi hiçbir dosya içermiyor.');
  }
  if (entryNames.length > maxEntries) {
    throw new Error(
      `GIRIS_SINIRI_ASILDI: Arşivdeki dosya sayısı (${entryNames.length}) güvenlik sınırını (${maxEntries}) aşıyor.`
    );
  }

  // Validate paths first
  for (const name of entryNames) {
    if (isUnsafeArchivePath(name)) {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: Arşiv içinde geçersiz veya dizin aşımı (Zip-Slip) içeren yol tespit edildi: "${name}".`
      );
    }
  }

  const zipManifest: ZipManifestEntry[] = [];
  let totalUncompressedBytes = 0;
  const rawFiles = new Map<string, string>();

  for (const name of entryNames) {
    const zipObj = zip.files[name];
    if (zipObj.dir) continue;

    // Extract raw bytes to measure exact uncompressed size and guard against zip bombs
    const rawEntryBuffer = await zipObj.async('nodebuffer');
    const uncompressedBytes = rawEntryBuffer.byteLength;
    const internalData = (zipObj as any)._data;
    const compressedBytes =
      typeof internalData?.compressedSize === 'number' && internalData.compressedSize > 0
        ? internalData.compressedSize
        : Math.max(1, Math.min(uncompressedBytes, buffer.byteLength));

    const ratio = uncompressedBytes / Math.max(1, compressedBytes);
    if (uncompressedBytes > 65536 && ratio > maxRatio) {
      throw new Error(
        `ZIP_BOMBASI_TESPITI: "${name}" girdisi aşırı sıkıştırma oranına sahip (${ratio.toFixed(1)}:1).`
      );
    }

    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > maxUncompressed) {
      throw new Error(
        `TOPLAM_ACILMIS_BOYUT_ASILDI: Arşivin açılmış boyutu (${totalUncompressedBytes} bayt) güvenlik sınırını (${maxUncompressed} bayt) aşıyor.`
      );
    }

    zipManifest.push({
      path: name,
      compressedBytes,
      uncompressedBytes,
      compressionRatio: Number(ratio.toFixed(2)),
      category: classifyZipEntry(name),
    });

    if (name.endsWith('.xml') || name === 'mimetype') {
      const text = rawEntryBuffer.toString('utf8');
      if (name.endsWith('.xml')) {
        assertXmlSafeNoEntities(text, name);
      }
      rawFiles.set(name, text);
    }
  }

  // Verify required IDML structure
  if (!rawFiles.has('designmap.xml')) {
    throw new Error(
      'GECERSIZ_IDML_ARSIVI: Arşivde "designmap.xml" bulunamadı. Standart bir ZIP veya DOCX dosyası IDML olarak kabul edilemez.'
    );
  }

  const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    processEntities: false,
    parseTagValue: false,
    trimValues: false,
  });

  const findings: IdmlValidationFinding[] = [];
  let findingCounter = 1;
  const addFinding = (
    severity: IdmlValidationFinding['severity'],
    code: IdmlValidationFinding['code'],
    message: string,
    targetId?: string,
    filePath?: string
  ) => {
    findings.push({
      findingId: `finding-${findingCounter++}`,
      severity,
      code,
      message,
      targetId,
      filePath,
    });
  };

  // Parse designmap.xml
  let designMapDoc: any;
  try {
    designMapDoc = xmlParser.parse(rawFiles.get('designmap.xml')!);
  } catch (err) {
    throw new Error(`XML_AYRISTIRMA_HATASI: designmap.xml ayrıştırılamadı (${(err as Error).message}).`);
  }

  const docNode = designMapDoc?.Document;
  if (!docNode) {
    throw new Error('GECERSIZ_IDML_DESIGNMAP: designmap.xml kök <Document> öğesi içermiyor.');
  }

  const idmlVersion = typeof docNode['@_DOMVersion'] === 'string' ? docNode['@_DOMVersion'] : null;

  // Check referenced packages in designmap.xml
  const declaredStoryRefs = toArray(docNode['idPkg:Story']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredSpreadRefs = toArray(docNode['idPkg:Spread']).map((n: any) => n?.['@_src']).filter(Boolean);
  const declaredMasterRefs = toArray(docNode['idPkg:MasterSpread']).map((n: any) => n?.['@_src']).filter(Boolean);

  for (const ref of [...declaredStoryRefs, ...declaredSpreadRefs, ...declaredMasterRefs]) {
    if (!rawFiles.has(ref)) {
      addFinding(
        'error',
        'MISSING_DESIGNMAP_TARGET',
        `designmap.xml içinde referans verilen "${ref}" paketi arşiv içinde bulunamadı.`,
        ref,
        'designmap.xml'
      );
    }
  }

  // Parse Spreads & MasterSpreads first to know all TextFrames and active ParentStory bindings
  const spreads: IdmlSpreadRecord[] = [];
  const textFrames: IdmlTextFrameRecord[] = [];
  const imageFrames: IdmlImageFrameRecord[] = [];
  const storyToFramesMap = new Map<string, Set<string>>();
  const storyToSpreadsMap = new Map<string, Set<string>>();

  const spreadEntries = zipManifest.filter(
    (e) => e.category === 'spread' || e.category === 'master-spread'
  );

  for (const entry of spreadEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let parsed: any;
    try {
      parsed = xmlParser.parse(xmlText);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${(err as Error).message}).`);
    }

    const pkgNode = parsed['idPkg:Spread'] || parsed['idPkg:MasterSpread'] || parsed;
    const spreadNode = pkgNode?.Spread || pkgNode?.MasterSpread;
    if (!spreadNode) continue;

    const spreadType: 'document-spread' | 'master-spread' =
      entry.category === 'master-spread' ? 'master-spread' : 'document-spread';
    const spreadId = String(spreadNode['@_Self'] || entry.path);

    const pageNodes = toArray(spreadNode.Page);
    const pages = pageNodes.map((p: any, idx: number) => ({
      pageId: String(p['@_Self'] || `${spreadId}_page_${idx + 1}`),
      name: String(p['@_Name'] || `${idx + 1}`),
      appliedMaster:
        p['@_AppliedMaster'] && p['@_AppliedMaster'] !== 'n' ? String(p['@_AppliedMaster']) : null,
      geometricBounds: parseBoundsAttribute(p['@_GeometricBounds']),
    }));

    const defaultPageName = pages[0]?.name;
    const defaultPageId = pages[0]?.pageId;

    const tfNodes = toArray(spreadNode.TextFrame);
    const spreadTfIds: string[] = [];

    for (const tf of tfNodes) {
      const frameId = String(tf['@_Self'] || '');
      if (!frameId) continue;
      spreadTfIds.push(frameId);

      const rawParentStory = tf['@_ParentStory'];
      const parentStoryId =
        rawParentStory && rawParentStory !== 'n' && String(rawParentStory).trim() !== ''
          ? String(rawParentStory)
          : null;

      const rawPrev = tf['@_PreviousTextFrame'];
      const previousFrameId =
        rawPrev && rawPrev !== 'n' && String(rawPrev).trim() !== '' ? String(rawPrev) : null;

      const rawNext = tf['@_NextTextFrame'];
      const nextFrameId =
        rawNext && rawNext !== 'n' && String(rawNext).trim() !== '' ? String(rawNext) : null;

      const colCountRaw = tf.TextFramePreference?.['@_TextColumnCount'];
      const columnCount = colCountRaw ? Number(colCountRaw) : undefined;

      if (parentStoryId) {
        if (!storyToFramesMap.has(parentStoryId)) {
          storyToFramesMap.set(parentStoryId, new Set());
        }
        storyToFramesMap.get(parentStoryId)!.add(frameId);

        if (!storyToSpreadsMap.has(parentStoryId)) {
          storyToSpreadsMap.set(parentStoryId, new Set());
        }
        storyToSpreadsMap.get(parentStoryId)!.add(spreadId);
      }

      textFrames.push({
        frameId,
        spreadId,
        spreadType,
        pageId: defaultPageId,
        pageName: defaultPageName,
        parentStoryId,
        parentStoryResolved: false, // updated after Stories are parsed
        previousFrameId,
        nextFrameId,
        objectStyle: tf['@_AppliedObjectStyle'] ? String(tf['@_AppliedObjectStyle']) : undefined,
        bounds: extractBoundsFromGeometry(tf),
        columnCount: Number.isFinite(columnCount) && (columnCount as number) > 0 ? columnCount : undefined,
        layerId: tf['@_ItemLayer'] ? String(tf['@_ItemLayer']) : undefined,
      });
    }

    // Extract Rectangle / Image frames
    const rectNodes = toArray(spreadNode.Rectangle);
    const spreadImgIds: string[] = [];
    for (const rect of rectNodes) {
      const imgNode = rect.Image || rect.PDF || rect.EPS;
      const contentType = rect['@_ContentType'] ? String(rect['@_ContentType']) : undefined;
      if (!imgNode && contentType !== 'GraphicType') continue;

      const frameId = String(rect['@_Self'] || '');
      if (!frameId) continue;
      spreadImgIds.push(frameId);

      const linkUri = imgNode?.Link?.['@_LinkResourceURI']
        ? String(imgNode.Link['@_LinkResourceURI'])
        : null;

      if (!linkUri) {
        addFinding(
          'warning',
          'UNLINKED_IMAGE_ASSET',
          `Görsel çerçevesi (${frameId}) içinde bağlı bir kaynak URI (LinkResourceURI) bulunamadı.`,
          frameId,
          entry.path
        );
      }

      imageFrames.push({
        frameId,
        spreadId,
        pageName: defaultPageName,
        linkedResourceUri: linkUri,
        contentType,
        bounds: extractBoundsFromGeometry(rect),
      });
    }

    spreads.push({
      spreadId,
      filePath: entry.path,
      spreadType,
      pageCount: pages.length,
      pages,
      textFrameIds: spreadTfIds,
      imageFrameIds: spreadImgIds,
    });
  }

  // Parse Stories/*.xml
  const stories: IdmlStoryRecord[] = [];
  const storyMap = new Map<string, IdmlStoryRecord>();
  const storyEntries = zipManifest.filter((e) => e.category === 'story');

  for (const entry of storyEntries) {
    const xmlText = rawFiles.get(entry.path);
    if (!xmlText) continue;

    let parsed: any;
    try {
      parsed = xmlParser.parse(xmlText);
    } catch (err) {
      throw new Error(`XML_AYRISTIRMA_HATASI: "${entry.path}" ayrıştırılamadı (${(err as Error).message}).`);
    }

    const pkgNode = parsed['idPkg:Story'] || parsed;
    const storyNode = pkgNode?.Story;
    if (!storyNode) continue;

    const storyId = String(storyNode['@_Self'] || '');
    if (!storyId) continue;

    const pRanges = toArray(storyNode.ParagraphStyleRange);
    const appliedPStyles = new Set<string>();
    const appliedCStyles = new Set<string>();
    const unsupportedSet = new Set<string>();
    const textChunks: string[] = [];

    for (const pr of pRanges) {
      if (pr['@_AppliedParagraphStyle']) {
        appliedPStyles.add(String(pr['@_AppliedParagraphStyle']));
      }
      if (pr.Table) unsupportedSet.add('Table');
      if (pr.Footnote) unsupportedSet.add('Footnote');
      if (pr.Note) unsupportedSet.add('Note');
      if (pr.AnchoredObjectSetting) unsupportedSet.add('AnchoredObject');

      const cRanges = toArray(pr.CharacterStyleRange);
      for (const cr of cRanges) {
        if (cr['@_AppliedCharacterStyle']) {
          appliedCStyles.add(String(cr['@_AppliedCharacterStyle']));
        }
        if (cr.Table) unsupportedSet.add('Table');
        if (cr.Footnote) unsupportedSet.add('Footnote');
        if (cr.Note) unsupportedSet.add('Note');
        if (cr.HyperlinkTextSource) unsupportedSet.add('HyperlinkTextSource');
        if (cr.AnchoredObjectSetting || cr.TextFrame || cr.Rectangle) {
          unsupportedSet.add('AnchoredObject');
        }

        const contentText = extractTextFromContentNode(cr.Content);
        if (contentText) textChunks.push(contentText);
        if (cr.Br !== undefined) textChunks.push('\n');
      }
      textChunks.push('\n');
    }

    const fullText = textChunks.join('').replace(/\n{3,}/g, '\n\n').trim();
    const words = fullText ? fullText.split(/\s+/).filter(Boolean) : [];
    const referencedByFrameIds = Array.from(storyToFramesMap.get(storyId) ?? []);
    const referencedOnSpreadIds = Array.from(storyToSpreadsMap.get(storyId) ?? []);
    const isActive = referencedByFrameIds.length > 0;
    const unsupportedConstructs = Array.from(unsupportedSet);

    if (!isActive) {
      addFinding(
        'warning',
        'ORPHAN_STORY',
        `Öykü (Self="${storyId}") arşivde mevcut ancak hiçbir görünür TextFrame tarafından referans alınmıyor (yetim öykü). Düzenleme işlemlerinde hedef alınmamalıdır.`,
        storyId,
        entry.path
      );
    }

    for (const construct of unsupportedConstructs) {
      addFinding(
        'info',
        'UNSUPPORTED_CONSTRUCT',
        `Öykü (${storyId}) içinde karmaşık InDesign yapısı tespit edildi: ${construct}. Manuel dizgi kontrolü önerilir.`,
        storyId,
        entry.path
      );
    }

    const record: IdmlStoryRecord = {
      storyId,
      filePath: entry.path,
      storyTitle: storyNode['@_StoryTitle'] ? String(storyNode['@_StoryTitle']) : undefined,
      characterCount: fullText.length,
      wordCount: words.length,
      paragraphCount: pRanges.length,
      sampleExcerpt: fullText.slice(0, 260),
      appliedParagraphStyles: Array.from(appliedPStyles),
      appliedCharacterStyles: Array.from(appliedCStyles),
      referencedByFrameIds,
      referencedOnSpreadIds,
      isActive,
      unsupportedConstructs,
    };

    stories.push(record);
    storyMap.set(storyId, record);
  }

  // Resolve ParentStory references & threading chains on TextFrames
  const frameById = new Map<string, IdmlTextFrameRecord>();
  for (const tf of textFrames) {
    frameById.set(tf.frameId, tf);
  }

  for (const tf of textFrames) {
    if (tf.parentStoryId) {
      if (storyMap.has(tf.parentStoryId)) {
        tf.parentStoryResolved = true;
      } else {
        tf.parentStoryResolved = false;
        addFinding(
          'error',
          'DANGLING_PARENT_STORY',
          `TextFrame (${tf.frameId}) mevcut olmayan bir ParentStory ("${tf.parentStoryId}") kimliğine referans veriyor.`,
          tf.frameId,
          tf.spreadId
        );
      }
    }

    if (tf.nextFrameId && !frameById.has(tf.nextFrameId)) {
      addFinding(
        'error',
        'BROKEN_THREAD_LINK',
        `TextFrame (${tf.frameId}) mevcut olmayan bir NextTextFrame ("${tf.nextFrameId}") çerçevesine işaret ediyor.`,
        tf.frameId,
        tf.spreadId
      );
    }
    if (tf.previousFrameId && !frameById.has(tf.previousFrameId)) {
      addFinding(
        'error',
        'BROKEN_THREAD_LINK',
        `TextFrame (${tf.frameId}) mevcut olmayan bir PreviousTextFrame ("${tf.previousFrameId}") çerçevesine işaret ediyor.`,
        tf.frameId,
        tf.spreadId
      );
    }
  }

  // Detect thread cycles
  const globallyVisitedFrames = new Set<string>();
  for (const tf of textFrames) {
    if (globallyVisitedFrames.has(tf.frameId)) continue;
    const pathVisited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = tf;
    while (curr && curr.nextFrameId) {
      if (pathVisited.has(curr.frameId)) {
        addFinding(
          'error',
          'THREAD_CYCLE_DETECTED',
          `Metin zincirinde (TextFrame thread) döngü tespit edildi: ${curr.frameId}.`,
          curr.frameId,
          curr.spreadId
        );
        break;
      }
      pathVisited.add(curr.frameId);
      globallyVisitedFrames.add(curr.frameId);
      curr = frameById.get(curr.nextFrameId);
    }
  }

  // Parse Resources/Styles.xml
  const styles: IdmlStyleRecord[] = [];
  if (rawFiles.has('Resources/Styles.xml')) {
    try {
      const stylesDoc = xmlParser.parse(rawFiles.get('Resources/Styles.xml')!);
      const root = stylesDoc['idPkg:Styles'] || stylesDoc;

      const collectStyles = (groupNode: any, tagName: string, kind: IdmlStyleRecord['kind']) => {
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
      };

      collectStyles(root.RootParagraphStyleGroup, 'ParagraphStyle', 'paragraph');
      collectStyles(root.RootCharacterStyleGroup, 'CharacterStyle', 'character');
      collectStyles(root.RootObjectStyleGroup, 'ObjectStyle', 'object');
      collectStyles(root.RootTableStyleGroup, 'TableStyle', 'table');
    } catch {
      // Non-fatal style parse warning
    }
  }

  // Parse Resources/Graphic.xml for swatches
  const swatches: string[] = [];
  if (rawFiles.has('Resources/Graphic.xml')) {
    try {
      const graphicDoc = xmlParser.parse(rawFiles.get('Resources/Graphic.xml')!);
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
  if (rawFiles.has('Resources/Fonts.xml')) {
    try {
      const fontsDoc = xmlParser.parse(rawFiles.get('Resources/Fonts.xml')!);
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

  const activeStoriesCount = stories.filter((s) => s.isActive).length;
  const orphanStoriesCount = stories.length - activeStoriesCount;
  const hasErrors = findings.some((f) => f.severity === 'error');
  const docSpreadsCount = spreads.filter((s) => s.spreadType === 'document-spread').length;
  const masterSpreadsCount = spreads.filter((s) => s.spreadType === 'master-spread').length;
  const totalPages = spreads
    .filter((s) => s.spreadType === 'document-spread')
    .reduce((acc, s) => acc + s.pageCount, 0);

  const fingerprintPayload = JSON.stringify({
    sha256,
    activeStoryIds: stories
      .filter((s) => s.isActive)
      .map((s) => s.storyId)
      .sort(),
    frameBindings: textFrames
      .map((tf) => `${tf.frameId}->${tf.parentStoryId ?? 'none'}`)
      .sort(),
  });
  const documentFingerprint = `idml-fp-${crypto
    .createHash('sha256')
    .update(fingerprintPayload)
    .digest('hex')
    .slice(0, 16)}`;

  const report: IdmlInspectionReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: options.fileId,
    fileName: options.fileName,
    sha256,
    documentFingerprint,
    inspectedAt: new Date().toISOString(),
    idmlVersion,
    status: hasErrors ? 'partially-parsed' : 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: zipManifest.length,
      totalUncompressedBytes,
      spreads: docSpreadsCount,
      masterSpreads: masterSpreadsCount,
      pages: totalPages,
      storiesTotal: stories.length,
      storiesActive: activeStoriesCount,
      storiesOrphan: orphanStoriesCount,
      textFrames: textFrames.length,
      imageFrames: imageFrames.length,
      paragraphStyles: styles.filter((s) => s.kind === 'paragraph').length,
      characterStyles: styles.filter((s) => s.kind === 'character').length,
      objectStyles: styles.filter((s) => s.kind === 'object').length,
      swatches: swatches.length,
    },
    zipManifest,
    spreads,
    stories,
    textFrames,
    imageFrames,
    styles,
    swatches,
    fonts,
    findings,
    isSampleData: Boolean(options.isSampleData),
  };

  return IdmlInspectionReportSchema.parse(report);
}
