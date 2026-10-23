import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  ContentSegment,
  ContentSegmentRole,
  EditorialContentRole,
  SCHEMA_VERSION,
  StructuredArticle,
  StructuredArticleSchema,
} from '../../contracts/src/index.ts';
import { assertXmlSafeNoEntities, isUnsafeArchivePath } from '../../idml-core/src/index.ts';

export interface DocxParseOptions {
  articleId: string;
  sourceFileId: string;
  fileName: string;
  isSampleData?: boolean;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
}

interface OrderedXmlNode {
  [tagName: string]: any;
  ':@'?: Record<string, string>;
}

function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key;
  }
  return null;
}

function getChildren(node: OrderedXmlNode): OrderedXmlNode[] {
  const tag = getTagName(node);
  if (!tag) return [];
  const val = node[tag];
  return Array.isArray(val) ? val : [];
}

function getAttr(node: OrderedXmlNode, attrName: string): string | null {
  const attrs = node[':@'];
  if (!attrs) return null;
  if (attrs[`@_${attrName}`] !== undefined) return String(attrs[`@_${attrName}`]);
  // Check without namespace prefix if needed
  for (const [k, v] of Object.entries(attrs)) {
    if (k.endsWith(`:${attrName}`) || k === `@_${attrName}`) {
      return String(v);
    }
  }
  return null;
}

function matchesTag(tag: string | null, localName: string): boolean {
  if (!tag) return false;
  return tag === localName || tag === `w:${localName}` || tag.endsWith(`:${localName}`);
}

interface ParagraphExtraction {
  text: string;
  styleVal: string | null;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  hasLinks: boolean;
  hasFootnoteRefs: boolean;
  footnoteIds: string[];
  hasDrawingOrImage: boolean;
  hasTrackedChanges: boolean;
  hasMath: boolean;
  embedRelIds: string[];
}

function walkParagraphNode(nodes: OrderedXmlNode[], acc: ParagraphExtraction): void {
  for (const node of nodes) {
    if ('#text' in node && node['#text'] !== undefined) {
      acc.text += String(node['#text']);
      continue;
    }
    const tag = getTagName(node);
    const children = getChildren(node);

    if (matchesTag(tag, 'pStyle')) {
      const val = getAttr(node, 'val');
      if (val) acc.styleVal = val;
    } else if (matchesTag(tag, 'b')) {
      const val = getAttr(node, 'val');
      if (val !== '0' && val !== 'false') acc.hasBold = true;
    } else if (matchesTag(tag, 'i')) {
      const val = getAttr(node, 'val');
      if (val !== '0' && val !== 'false') acc.hasItalic = true;
    } else if (matchesTag(tag, 'u')) {
      const val = getAttr(node, 'val');
      if (val !== 'none') acc.hasUnderline = true;
    } else if (matchesTag(tag, 'hyperlink')) {
      acc.hasLinks = true;
    } else if (matchesTag(tag, 'footnoteReference') || matchesTag(tag, 'endnoteReference')) {
      acc.hasFootnoteRefs = true;
      const fnId = getAttr(node, 'id');
      if (fnId) acc.footnoteIds.push(fnId);
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict')) {
      acc.hasDrawingOrImage = true;
    } else if (matchesTag(tag, 'blip')) {
      const embed = getAttr(node, 'embed');
      if (embed) acc.embedRelIds.push(embed);
    } else if (matchesTag(tag, 'ins') || matchesTag(tag, 'del')) {
      acc.hasTrackedChanges = true;
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
    } else if (matchesTag(tag, 'br') || matchesTag(tag, 'cr')) {
      acc.text += '\n';
    } else if (matchesTag(tag, 'tab')) {
      acc.text += '\t';
    }

    if (children.length > 0) {
      walkParagraphNode(children, acc);
    }
  }
}

function extractTableSummary(tblChildren: OrderedXmlNode[]): {
  text: string;
  rows: number;
  cols: number;
} {
  let rows = 0;
  let maxCols = 0;
  const rowTexts: string[] = [];

  for (const child of tblChildren) {
    const tag = getTagName(child);
    if (matchesTag(tag, 'tr')) {
      rows++;
      let colsInRow = 0;
      const cellTexts: string[] = [];
      for (const trChild of getChildren(child)) {
        if (matchesTag(getTagName(trChild), 'tc')) {
          colsInRow++;
          const acc: ParagraphExtraction = {
            text: '',
            styleVal: null,
            hasBold: false,
            hasItalic: false,
            hasUnderline: false,
            hasLinks: false,
            hasFootnoteRefs: false,
            footnoteIds: [],
            hasDrawingOrImage: false,
            hasTrackedChanges: false,
            hasMath: false,
            embedRelIds: [],
          };
          walkParagraphNode(getChildren(trChild), acc);
          cellTexts.push(acc.text.trim());
        }
      }
      if (colsInRow > maxCols) maxCols = colsInRow;
      rowTexts.push(cellTexts.join(' | '));
    }
  }

  return {
    text: rowTexts.join('\n'),
    rows,
    cols: maxCols,
  };
}

function inferRoleAndHeading(
  styleVal: string | null,
  text: string,
  nonEmptyParagraphIndex: number
): { role: ContentSegmentRole; headingLevel: number | null } {
  const s = (styleVal ?? '').toLowerCase();
  if (s === 'title' || s === 'baslik' || s === 'headline') {
    return { role: 'headline', headingLevel: 1 };
  }
  if (s === 'subtitle' || s === 'altbaslik' || s === 'deck') {
    return { role: 'subtitle', headingLevel: 2 };
  }
  if (s.includes('byline') || s.includes('author') || s.includes('yazar')) {
    return { role: 'byline', headingLevel: null };
  }
  if (s.includes('quote') || s.includes('alinti') || s.includes('pullquote')) {
    return { role: 'pullQuote', headingLevel: null };
  }
  if (s.includes('caption') || s.includes('resimalti') || s.includes('figure')) {
    return { role: 'caption', headingLevel: null };
  }
  if (s.includes('lead') || s.includes('spot')) {
    return { role: 'lead', headingLevel: null };
  }
  const headingMatch = s.match(/heading\s*([1-6])/i) || s.match(/^h([1-6])$/i);
  if (headingMatch) {
    const level = Number(headingMatch[1]);
    if (level === 1 && nonEmptyParagraphIndex === 0) {
      return { role: 'headline', headingLevel: 1 };
    }
    return { role: 'heading', headingLevel: level };
  }

  if (nonEmptyParagraphIndex === 0 && text.length <= 160) {
    return { role: 'headline', headingLevel: 1 };
  }
  if (
    nonEmptyParagraphIndex === 1 &&
    text.length <= 90 &&
    (/^(söyleşi|röportaj|yazı|metin|fotoğraf|hazırlayan|by)\s*[:—-]/i.test(text) ||
      text.split(/\s+/).length <= 6)
  ) {
    return { role: 'byline', headingLevel: null };
  }

  return { role: 'body', headingLevel: null };
}

function inferEditorialType(segments: ContentSegment[]): EditorialContentRole {
  const bodySegments = segments.filter((s) => s.role === 'body' || s.role === 'lead');
  const fullText = segments.map((s) => s.text).join('\n');

  // Check interview speaker patterns (e.g. "Soru:", "Yanıt:", speaker prefixes)
  const speakerLines = bodySegments.filter((s) =>
    /^([A-ZÇĞİÖŞÜ][a-zçğıöşüA-ZÇĞİÖŞÜ\s.]{1,28})\s*:\s+\S/.test(s.text.trim())
  );
  if (speakerLines.length >= 2 || /söyleşi|röportaj/i.test(fullText)) {
    return 'interview';
  }
  if (
    bodySegments.length >= 4 &&
    bodySegments.every((s) => s.wordCount > 0 && s.wordCount <= 14)
  ) {
    return 'poetry';
  }
  if (/kitap incelemesi|eleştiri|isbn|yayınları/i.test(fullText)) {
    return 'review';
  }
  if (/dosya|özel bölüm/i.test(fullText)) {
    return 'dossier';
  }
  return 'essay';
}

export async function parseDocxBuffer(
  buffer: Buffer,
  options: DocxParseOptions
): Promise<StructuredArticle> {
  const maxCompressed = options.maxCompressedBytes ?? 25 * 1024 * 1024;
  const maxUncompressed = options.maxUncompressedBytes ?? 60 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 1000;

  if (buffer.byteLength > maxCompressed) {
    throw new Error(
      `BOYUT_SINIRI_ASILDI: DOCX boyutu (${buffer.byteLength} bayt) izin verilen sınırı (${maxCompressed} bayt) aşıyor.`
    );
  }

  const sourceSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  } catch (err) {
    throw new Error(
      `BOZUK_DOCX_ARSIVI: Dosya geçerli bir ZIP/DOCX paketi olarak açılamadı (${(err as Error).message}).`
    );
  }

  const entryNames = Object.keys(zip.files);
  if (entryNames.length === 0) {
    throw new Error('BOS_DOCX_ARSIVI: Arşiv hiçbir girdi içermiyor.');
  }
  if (entryNames.length > maxEntries) {
    throw new Error(`GIRIS_SINIRI_ASILDI: DOCX girdi sayısı (${entryNames.length}) sınırı aşıyor.`);
  }

  for (const name of entryNames) {
    if (isUnsafeArchivePath(name)) {
      throw new Error(
        `GUVENSIZ_ARSIV_YOLU: DOCX içinde geçersiz veya dizin aşımı içeren yol tespit edildi: "${name}".`
      );
    }
  }

  if (!zip.files['word/document.xml']) {
    throw new Error(
      'GECERSIZ_DOCX_YAPISI: Arşivde "word/document.xml" bulunamadı; geçerli bir Word (.docx) belgesi değil.'
    );
  }

  let totalUncompressed = 0;
  let embeddedMediaCount = 0;
  for (const name of entryNames) {
    const f = zip.files[name];
    if (f.dir) continue;
    const raw = await f.async('nodebuffer');
    totalUncompressed += raw.byteLength;
    if (totalUncompressed > maxUncompressed) {
      throw new Error('TOPLAM_ACILMIS_BOYUT_ASILDI: DOCX açılmış boyutu güvenlik sınırını aşıyor.');
    }
    if (name.startsWith('word/media/')) {
      embeddedMediaCount++;
    }
  }

  const docXmlText = await zip.files['word/document.xml'].async('string');
  assertXmlSafeNoEntities(docXmlText, 'word/document.xml');

  const orderedParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
  });

  // Parse relationship map if present
  const relMap = new Map<string, string>();
  if (zip.files['word/_rels/document.xml.rels']) {
    const relsXml = await zip.files['word/_rels/document.xml.rels'].async('string');
    assertXmlSafeNoEntities(relsXml, 'word/_rels/document.xml.rels');
    const flatParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      processEntities: false,
    });
    const relsObj = flatParser.parse(relsXml);
    const relList = relsObj?.Relationships?.Relationship;
    const arr = Array.isArray(relList) ? relList : relList ? [relList] : [];
    for (const r of arr) {
      if (r['@_Id'] && r['@_Target']) {
        relMap.set(String(r['@_Id']), String(r['@_Target']));
      }
    }
  }

  // Parse footnotes if present
  const footnoteTextById = new Map<string, string>();
  if (zip.files['word/footnotes.xml']) {
    const fnXml = await zip.files['word/footnotes.xml'].async('string');
    assertXmlSafeNoEntities(fnXml, 'word/footnotes.xml');
    const fnTree = orderedParser.parse(fnXml) as OrderedXmlNode[];
    for (const rootNode of fnTree) {
      if (matchesTag(getTagName(rootNode), 'footnotes')) {
        for (const fnNode of getChildren(rootNode)) {
          if (matchesTag(getTagName(fnNode), 'footnote')) {
            const id = getAttr(fnNode, 'id');
            const typeAttr = getAttr(fnNode, 'type');
            if (!id || id === '0' || id === '-1' || typeAttr === 'separator') continue;
            const acc: ParagraphExtraction = {
              text: '',
              styleVal: null,
              hasBold: false,
              hasItalic: false,
              hasUnderline: false,
              hasLinks: false,
              hasFootnoteRefs: false,
              footnoteIds: [],
              hasDrawingOrImage: false,
              hasTrackedChanges: false,
              hasMath: false,
              embedRelIds: [],
            };
            walkParagraphNode(getChildren(fnNode), acc);
            if (acc.text.trim()) {
              footnoteTextById.set(id, acc.text.trim());
            }
          }
        }
      }
    }
  }

  const docTree = orderedParser.parse(docXmlText) as OrderedXmlNode[];
  let bodyChildren: OrderedXmlNode[] = [];
  for (const rootNode of docTree) {
    if (matchesTag(getTagName(rootNode), 'document')) {
      for (const child of getChildren(rootNode)) {
        if (matchesTag(getTagName(child), 'body')) {
          bodyChildren = getChildren(child);
          break;
        }
      }
    }
  }

  const segments: ContentSegment[] = [];
  const images: StructuredArticle['images'] = [];
  const warnings: string[] = [];
  let blockCounter = 0;
  let nonEmptyParagraphIndex = 0;
  let tablesDetected = 0;
  let footnotesDetected = 0;

  for (const blockNode of bodyChildren) {
    const tag = getTagName(blockNode);
    if (!tag || matchesTag(tag, 'sectPr')) continue;

    if (matchesTag(tag, 'p')) {
      const acc: ParagraphExtraction = {
        text: '',
        styleVal: null,
        hasBold: false,
        hasItalic: false,
        hasUnderline: false,
        hasLinks: false,
        hasFootnoteRefs: false,
        footnoteIds: [],
        hasDrawingOrImage: false,
        hasTrackedChanges: false,
        hasMath: false,
        embedRelIds: [],
      };
      walkParagraphNode(getChildren(blockNode), acc);

      const cleanText = acc.text.replace(/\r\n/g, '\n').trim();
      if (!cleanText && !acc.hasDrawingOrImage && !acc.hasMath) {
        continue;
      }

      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const notes: string[] = [];
      let preservationStatus: ContentSegment['preservationStatus'] = 'preserved';

      if (acc.hasTrackedChanges) {
        preservationStatus = 'review-required';
        const msg = `${sourceBlockId}: İzlenen değişiklik (Track Changes w:ins/w:del) tespit edildi; editör onayı gerekir.`;
        notes.push(msg);
        warnings.push(msg);
      }
      if (acc.hasMath) {
        preservationStatus = 'unsupported';
        const msg = `${sourceBlockId}: Word matematiksel denklem (oMath) öğesi tespit edildi; InDesign dizgisi için manuel kontrol gerekir.`;
        notes.push(msg);
        warnings.push(msg);
      }
      if (acc.hasDrawingOrImage) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        const msg = `${sourceBlockId}: Paragraf içi gömülü görsel/çizim referansı tespit edildi.`;
        notes.push(msg);
        for (const rId of acc.embedRelIds) {
          const targetPath = relMap.get(rId) ?? `word/media/${rId}`;
          images.push({
            imageId: `img-${images.length + 1}`,
            targetPath,
            captionCandidate: cleanText || null,
            status: 'embedded-reference',
          });
        }
      }
      if (acc.hasFootnoteRefs) {
        preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
        notes.push(`${sourceBlockId}: Dipnot referansı (${acc.footnoteIds.join(', ')}) içeriyor.`);
      }

      const { role, headingLevel } = inferRoleAndHeading(
        acc.styleVal,
        cleanText,
        nonEmptyParagraphIndex
      );
      if (cleanText) nonEmptyParagraphIndex++;

      const words = cleanText ? cleanText.split(/\s+/).filter(Boolean) : [];

      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: acc.hasMath && !cleanText ? 'unsupported' : role,
        styleName: acc.styleVal,
        headingLevel,
        text: cleanText || '[Gömülü Nesne / Görsel Bloğu]',
        charCount: cleanText.length,
        wordCount: words.length,
        inlineFormatting: {
          hasBold: acc.hasBold,
          hasItalic: acc.hasItalic,
          hasUnderline: acc.hasUnderline,
          hasLinks: acc.hasLinks,
          hasFootnoteRefs: acc.hasFootnoteRefs,
        },
        tableMetadata: null,
        preservationStatus,
        notes,
      });

      // Immediately append any referenced footnotes in deterministic order
      for (const fnId of acc.footnoteIds) {
        const fnText = footnoteTextById.get(fnId);
        if (fnText) {
          footnotesDetected++;
          blockCounter++;
          const fnBlockId = `block-${blockCounter}`;
          const fnWords = fnText.split(/\s+/).filter(Boolean);
          segments.push({
            sourceBlockId: fnBlockId,
            orderIndex: segments.length,
            role: 'footnote',
            styleName: `Footnote #${fnId}`,
            headingLevel: null,
            text: fnText,
            charCount: fnText.length,
            wordCount: fnWords.length,
            inlineFormatting: {
              hasBold: false,
              hasItalic: false,
              hasUnderline: false,
              hasLinks: false,
              hasFootnoteRefs: false,
            },
            tableMetadata: null,
            preservationStatus: 'review-required',
            notes: [`Üst blok ${sourceBlockId} içindeki #${fnId} numaralı dipnot metni.`],
          });
        }
      }
    } else if (matchesTag(tag, 'tbl')) {
      tablesDetected++;
      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const tblSummary = extractTableSummary(getChildren(blockNode));
      const words = tblSummary.text ? tblSummary.text.split(/\s+/).filter(Boolean) : [];
      const warnMsg = `${sourceBlockId}: Tablo yapısı (${tblSummary.rows} satır x ${tblSummary.cols} sütun) tespit edildi. InDesign tablo stili eşleştirmesi için inceleme gerekir.`;
      warnings.push(warnMsg);

      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: 'table',
        styleName: 'TableGrid',
        headingLevel: null,
        text: tblSummary.text || '[Boş Tablo]',
        charCount: tblSummary.text.length,
        wordCount: words.length,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
        },
        tableMetadata: {
          rows: tblSummary.rows,
          cols: tblSummary.cols,
        },
        preservationStatus: 'review-required',
        notes: [warnMsg],
      });
    } else {
      // Other body-level construct (e.g., sdt, customXml)
      blockCounter++;
      const sourceBlockId = `block-${blockCounter}`;
      const warnMsg = `${sourceBlockId}: Desteklenmeyen üst düzey DOCX yapı öğesi (<${tag}>) tespit edildi.`;
      warnings.push(warnMsg);
      segments.push({
        sourceBlockId,
        orderIndex: segments.length,
        role: 'unsupported',
        styleName: tag,
        headingLevel: null,
        text: `[Desteklenmeyen Yapı: <${tag}>]`,
        charCount: 0,
        wordCount: 0,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
        },
        tableMetadata: null,
        preservationStatus: 'unsupported',
        notes: [warnMsg],
      });
    }
  }

  const headlineSeg = segments.find((s) => s.role === 'headline') ?? segments[0];
  const subtitleSeg = segments.find((s) => s.role === 'subtitle') ?? null;
  const bylineSeg = segments.find((s) => s.role === 'byline') ?? null;

  const title = headlineSeg?.text?.slice(0, 180) || options.fileName.replace(/\.docx$/i, '');
  const editorialType = inferEditorialType(segments);

  const preservedBlocks = segments.filter((s) => s.preservationStatus === 'preserved').length;
  const reviewRequiredBlocks = segments.filter((s) => s.preservationStatus === 'review-required').length;
  const unsupportedBlocks = segments.filter((s) => s.preservationStatus === 'unsupported').length;

  const totalCharactersExtracted = segments.reduce((sum, s) => sum + s.charCount, 0);
  const totalWordsExtracted = segments.reduce((sum, s) => sum + s.wordCount, 0);

  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: options.articleId,
    sourceFileId: options.sourceFileId,
    sourceFileName: options.fileName,
    sourceSha256,
    importedAt: new Date().toISOString(),
    editorialType,
    title,
    bylineCandidate: bylineSeg?.text ?? null,
    subtitleCandidate: subtitleSeg?.text ?? null,
    segments,
    images,
    lossAccounting: {
      totalSourceBlocks: segments.length,
      preservedBlocks,
      reviewRequiredBlocks,
      unsupportedBlocks,
      totalCharactersExtracted,
      totalWordsExtracted,
      footnotesDetected,
      tablesDetected,
      embeddedMediaCount,
      warnings,
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: Boolean(options.isSampleData),
  };

  return StructuredArticleSchema.parse(article);
}
