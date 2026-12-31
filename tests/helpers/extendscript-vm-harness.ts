import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { inflateRawSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import {
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
} from '../../packages/native-bridge/src/appleevent-runner.ts';

const jsxSource = readFileSync(DEFAULT_HOST_RUNTIME_JSX_PATH, 'utf8');

export type MockFaultStage = 'pre-save' | 'post-reopen' | 'always';

export interface MockExtendScriptFaultInjection {
  /** Override host app.name (e.g. 'Adobe InDesign 2027'). */
  appName?: string;
  /** Override host app.version. */
  appVersion?: string;
  /** Optional stage selector for typography/structural faults (defaults to oversetStage ?? 'always'). */
  faultStage?: MockFaultStage | null;
  /** Simulate native overset at pre-save, post-reopen, or always. */
  oversetStage?: MockFaultStage | null;
  /** Frame index (0-based) to mark overset (defaults to last frame of first active story). */
  oversetFrameIndex?: number;
  /** Set appliedParagraphStyle = null on the given 0-based paragraph index. */
  nullParagraphStyleIndex?: number;
  /** Set pointSize = null on the given 0-based paragraph index. */
  nullPointSizeIndex?: number;
  /** Set leading = 'AUTO' (non-numeric) on the given 0-based paragraph index. */
  nullLeadingIndex?: number;
  /** Override pointSize on a specific 0-based paragraph index. */
  alteredPointSize?: { index: number; pointSize: number };
  /** Set story.overflows = undefined so JSX reports null / unmeasurable overset. */
  nonBooleanStoryOverset?: boolean;
  /** Set frame.overflows = undefined on the given 0-based frame index. */
  nonBooleanFrameOversetIndex?: number;
  /** Reorder story.textContainers without changing previousTextFrame/nextTextFrame. */
  containerFrameOrderMismatch?: boolean;
  /** Mark listed font families/names as missing/uninstalled (or inject missing font if absent). */
  missingFonts?: string[];
  /** Mutate story text contents at the matching stage. */
  storyTextMutation?: {
    stage?: MockFaultStage;
    append?: string;
    replaceWith?: string;
  };
  /** Break linked frame chain at the matching stage. */
  breakFrameChain?: {
    stage?: MockFaultStage;
    frameIndex?: number;
  };
  /** Drift frame geometricBounds at the matching stage. */
  frameBoundsDrift?: {
    stage?: MockFaultStage;
    frameIndex?: number;
    deltaPt?: number;
  };
  /** Override exported PDF page count (e.g., 1 to trigger PDF_INSUFFICIENT_PAGES). */
  pdfPageCountOverride?: number;
  /** Omit 0-based paragraph indices from exported PDF text. */
  omitPdfParagraphIndices?: number[];
  /** Write corrupt bytes instead of a valid PDF on exportFile. */
  corruptPdfBytes?: string;
}

export interface MockExtendScriptHostOptions {
  appName?: string;
  appVersion?: string;
  faults?: MockExtendScriptFaultInjection;
}

interface ParsedStyleSpec {
  selfId: string;
  name: string;
  appliedFont: string | null;
  pointSize: number | null;
  leading: number | null;
}

interface ParsedFontSpec {
  name: string;
  fontFamily: string;
  postScriptName: string;
  installed: boolean;
}

interface ParsedPageSpec {
  selfId: string;
  name: string;
  bounds: [number, number, number, number];
}

interface ParsedFrameSpec {
  selfId: string;
  name: string;
  parentStoryId: string | null;
  previousFrameSelf: string | null;
  nextFrameSelf: string | null;
  visible: boolean;
  bounds: [number, number, number, number];
  pageSelfId: string | null;
  columnCount: number;
}

interface ParsedSpreadSpec {
  selfId: string;
  pages: ParsedPageSpec[];
  frames: ParsedFrameSpec[];
}

interface ParsedParagraphSpec {
  text: string;
  styleName: string;
  fontFamily: string | null;
  pointSize: number | null;
  leading: number | null;
}

interface ParsedStorySpec {
  selfId: string;
  name: string | null;
  paragraphs: ParsedParagraphSpec[];
}

interface DocumentBlueprint {
  horizontalUnits: string;
  verticalUnits: string;
  fonts: ParsedFontSpec[];
  styles: ParsedStyleSpec[];
  spreads: ParsedSpreadSpec[];
  stories: ParsedStorySpec[];
}

const idmlXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: false,
  parseTagValue: false,
  trimValues: false,
});

function toArr<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function xmlTextVal(node: unknown): string | null {
  if (node === null || node === undefined) return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node === 'object' && '#text' in (node as Record<string, unknown>)) {
    const val = (node as Record<string, unknown>)['#text'];
    return val === null || val === undefined ? null : String(val);
  }
  return null;
}

function readZipEntriesSync(zipBuffer: Buffer): Map<string, Buffer> {
  const minEocdOffset = Math.max(0, zipBuffer.length - 65558);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: EOCD signature not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let pos = zipBuffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > zipBuffer.length || zipBuffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry.');
    }
    const method = zipBuffer.readUInt16LE(pos + 10);
    const compressedSize = zipBuffer.readUInt32LE(pos + 20);
    const fileNameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(pos + 42);
    const fileName = zipBuffer.toString('utf8', pos + 46, pos + 46 + fileNameLen);
    pos += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${fileName}`);
    }
    const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      data = inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${fileName}`);
    }
    entries.set(fileName, data);
  }
  return entries;
}

function parseBoundsAttr(raw: unknown): [number, number, number, number] {
  if (typeof raw !== 'string') return [0, 0, 841.89, 595.28];
  const nums = raw.trim().split(/\s+/).map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    return [0, 0, 841.89, 595.28];
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseAffineTransformBounds(
  bounds: [number, number, number, number],
  transformRaw: unknown,
): [number, number, number, number] {
  if (typeof transformRaw !== 'string') return bounds;
  const parts = transformRaw.trim().split(/\s+/).map(Number);
  if (parts.length !== 6 || parts.some((n) => !Number.isFinite(n))) return bounds;
  const [a, b, c, d, tx, ty] = parts as [number, number, number, number, number, number];
  const corners = [
    [bounds[1], bounds[0]],
    [bounds[3], bounds[0]],
    [bounds[3], bounds[2]],
    [bounds[1], bounds[2]],
  ] as const;
  const xs = corners.map(([x, y]) => a * x + c * y + tx);
  const ys = corners.map(([x, y]) => b * x + d * y + ty);
  return [
    Math.min(...ys),
    Math.min(...xs),
    Math.max(...ys),
    Math.max(...xs),
  ];
}

function collectParagraphStylesRecursive(node: Record<string, any>, out: ParsedStyleSpec[]): void {
  for (const ps of toArr(node.ParagraphStyle)) {
    if (!ps || typeof ps !== 'object') continue;
    const selfId = String(ps['@_Self'] ?? '');
    const name = String(ps['@_Name'] ?? selfId.replace(/^ParagraphStyle\//, ''));
    const pointSizeRaw = ps['@_PointSize'] !== undefined ? Number(ps['@_PointSize']) : NaN;
    const appliedFont = xmlTextVal(ps.Properties?.AppliedFont);
    const leadingRaw = xmlTextVal(ps.Properties?.Leading);
    const leadingNum = leadingRaw !== null ? Number(leadingRaw) : NaN;
    out.push({
      selfId,
      name,
      appliedFont,
      pointSize: Number.isFinite(pointSizeRaw) ? pointSizeRaw : null,
      leading: Number.isFinite(leadingNum) ? leadingNum : null,
    });
  }
  for (const grp of toArr(node.ParagraphStyleGroup)) {
    if (grp && typeof grp === 'object') {
      collectParagraphStylesRecursive(grp, out);
    }
  }
}

function collectTextFramesFromSpreadNode(
  container: Record<string, any>,
  parentTransformChain: Array<[number, number, number, number, number, number]>,
  ancestorsVisible: boolean,
  out: Array<{ node: Record<string, any>; visible: boolean; bounds: [number, number, number, number] }>,
): void {
  for (const tf of toArr(container.TextFrame)) {
    if (!tf || typeof tf !== 'object') continue;
    const localBounds = parseBoundsAttr(tf['@_GeometricBounds']);
    let transformed = parseAffineTransformBounds(localBounds, tf['@_ItemTransform']);
    for (let i = parentTransformChain.length - 1; i >= 0; i -= 1) {
      const [a, b, c, d, tx, ty] = parentTransformChain[i]!;
      transformed = parseAffineTransformBounds(transformed, `${a} ${b} ${c} ${d} ${tx} ${ty}`);
    }
    const visAttr = tf['@_Visible'];
    const selfVisible = visAttr === undefined || visAttr === 'true' || visAttr === true || visAttr === '1';
    out.push({
      node: tf,
      visible: ancestorsVisible && selfVisible,
      bounds: transformed,
    });
  }
  for (const grp of toArr(container.Group)) {
    if (!grp || typeof grp !== 'object') continue;
    const trRaw = typeof grp['@_ItemTransform'] === 'string' ? grp['@_ItemTransform'].trim().split(/\s+/).map(Number) : [1, 0, 0, 1, 0, 0];
    const tr: [number, number, number, number, number, number] =
      trRaw.length === 6 && trRaw.every(Number.isFinite)
        ? [trRaw[0]!, trRaw[1]!, trRaw[2]!, trRaw[3]!, trRaw[4]!, trRaw[5]!]
        : [1, 0, 0, 1, 0, 0];
    const visAttr = grp['@_Visible'];
    const grpVisible = visAttr === undefined || visAttr === 'true' || visAttr === true || visAttr === '1';
    collectTextFramesFromSpreadNode(grp, [...parentTransformChain, tr], ancestorsVisible && grpVisible, out);
  }
}

function parseIdmlBufferToBlueprintSync(idmlBuffer: Buffer): DocumentBlueprint {
  const entries = readZipEntriesSync(idmlBuffer);
  const designmapBuf = entries.get('designmap.xml');
  if (!designmapBuf) {
    throw new Error('Invalid IDML: missing designmap.xml');
  }
  const designmapDoc = idmlXmlParser.parse(designmapBuf.toString('utf8'));
  const docNode = designmapDoc?.Document;
  if (!docNode) {
    throw new Error('Invalid IDML: missing Document node in designmap.xml');
  }

  let horizontalUnits = 'POINTS';
  let verticalUnits = 'POINTS';
  for (const prefRef of toArr(docNode['idPkg:Preferences']).map((n: any) => n?.['@_src']).filter(Boolean)) {
    const prefBuf = entries.get(prefRef);
    if (!prefBuf) continue;
    const prefDoc = idmlXmlParser.parse(prefBuf.toString('utf8'));
    const vp = prefDoc?.['idPkg:Preferences']?.ViewPreference;
    if (vp) {
      if (typeof vp['@_HorizontalMeasurementUnits'] === 'string') {
        horizontalUnits = vp['@_HorizontalMeasurementUnits'].toUpperCase();
      }
      if (typeof vp['@_VerticalMeasurementUnits'] === 'string') {
        verticalUnits = vp['@_VerticalMeasurementUnits'].toUpperCase();
      }
    }
  }

  const fonts: ParsedFontSpec[] = [];
  for (const fontRef of toArr(docNode['idPkg:Fonts']).map((n: any) => n?.['@_src']).filter(Boolean)) {
    const fontBuf = entries.get(fontRef);
    if (!fontBuf) continue;
    const fontDoc = idmlXmlParser.parse(fontBuf.toString('utf8'));
    const families = toArr(fontDoc?.['idPkg:Fonts']?.FontFamily);
    for (const fam of families) {
      const famName = String(fam?.['@_Name'] ?? '');
      for (const fnt of toArr(fam?.Font)) {
        fonts.push({
          name: String(fnt?.['@_Name'] ?? famName),
          fontFamily: famName || String(fnt?.['@_FullName'] ?? ''),
          postScriptName: String(fnt?.['@_PostScriptName'] ?? fnt?.['@_Name'] ?? ''),
          installed: String(fnt?.['@_Status'] ?? '') === 'Installed',
        });
      }
    }
  }

  const styles: ParsedStyleSpec[] = [];
  for (const styleRef of toArr(docNode['idPkg:Styles']).map((n: any) => n?.['@_src']).filter(Boolean)) {
    const styleBuf = entries.get(styleRef);
    if (!styleBuf) continue;
    const styleDoc = idmlXmlParser.parse(styleBuf.toString('utf8'));
    const rootGroup = styleDoc?.['idPkg:Styles']?.RootParagraphStyleGroup;
    if (rootGroup) {
      collectParagraphStylesRecursive(rootGroup, styles);
    }
  }
  const styleById = new Map<string, ParsedStyleSpec>();
  for (const st of styles) {
    styleById.set(st.selfId, st);
    styleById.set(st.name, st);
  }

  const spreads: ParsedSpreadSpec[] = [];
  for (const spreadRef of toArr(docNode['idPkg:Spread']).map((n: any) => n?.['@_src']).filter(Boolean)) {
    const spreadBuf = entries.get(spreadRef);
    if (!spreadBuf) continue;
    const spreadDoc = idmlXmlParser.parse(spreadBuf.toString('utf8'));
    const spreadNodes = toArr(spreadDoc?.['idPkg:Spread']?.Spread);
    for (const sp of spreadNodes) {
      const spSelf = String(sp?.['@_Self'] ?? '');
      const pages: ParsedPageSpec[] = [];
      for (const pg of toArr(sp?.Page)) {
        const rawBounds = parseBoundsAttr(pg?.['@_GeometricBounds']);
        const spreadBounds = parseAffineTransformBounds(rawBounds, pg?.['@_ItemTransform']);
        pages.push({
          selfId: String(pg?.['@_Self'] ?? ''),
          name: String(pg?.['@_Name'] ?? String(pages.length + 1)),
          bounds: spreadBounds,
        });
      }

      const rawFrames: Array<{ node: Record<string, any>; visible: boolean; bounds: [number, number, number, number] }> = [];
      collectTextFramesFromSpreadNode(sp, [], true, rawFrames);

      const frames: ParsedFrameSpec[] = rawFrames.map((rf) => {
        const cy = (rf.bounds[0] + rf.bounds[2]) / 2;
        const cx = (rf.bounds[1] + rf.bounds[3]) / 2;
        let matchedPage = pages.find(
          (pg) => cy >= pg.bounds[0] - 1 && cy <= pg.bounds[2] + 1 && cx >= pg.bounds[1] - 1 && cx <= pg.bounds[3] + 1,
        );
        if (!matchedPage && pages.length === 1) {
          matchedPage = pages[0];
        }
        const prevAttr = rf.node['@_PreviousTextFrame'];
        const nextAttr = rf.node['@_NextTextFrame'];
        const colAttr = rf.node.TextFramePreference?.['@_TextColumnCount'];
        const colCount = colAttr !== undefined && Number.isFinite(Number(colAttr)) ? Number(colAttr) : 1;
        return {
          selfId: String(rf.node['@_Self'] ?? ''),
          name: String(rf.node['@_Name'] ?? rf.node['@_Self'] ?? ''),
          parentStoryId: typeof rf.node['@_ParentStory'] === 'string' ? rf.node['@_ParentStory'] : null,
          previousFrameSelf: typeof prevAttr === 'string' && prevAttr !== 'n' && prevAttr.length > 0 ? prevAttr : null,
          nextFrameSelf: typeof nextAttr === 'string' && nextAttr !== 'n' && nextAttr.length > 0 ? nextAttr : null,
          visible: rf.visible,
          bounds: rf.bounds,
          pageSelfId: matchedPage?.selfId ?? null,
          columnCount: colCount,
        };
      });

      spreads.push({ selfId: spSelf, pages, frames });
    }
  }

  const stories: ParsedStorySpec[] = [];
  for (const storyRef of toArr(docNode['idPkg:Story']).map((n: any) => n?.['@_src']).filter(Boolean)) {
    const storyBuf = entries.get(storyRef);
    if (!storyBuf) continue;
    const storyXml = storyBuf.toString('utf8');
    const storyDoc = idmlXmlParser.parse(storyXml);
    const storyNode = storyDoc?.['idPkg:Story']?.Story ?? storyDoc?.Story;
    const storySelf = String(storyNode?.['@_Self'] ?? '');
    const storyTitle = typeof storyNode?.['@_StoryTitle'] === 'string' ? storyNode['@_StoryTitle'] : null;
    const extracted = extractStoryParagraphsFromXml(storyXml);
    const paragraphs: ParsedParagraphSpec[] = extracted.map((ep) => {
      const styleLookup = styleById.get(ep.paragraphStyleId) ?? styleById.get(ep.paragraphStyleId.replace(/^ParagraphStyle\//, ''));
      const styleName = styleLookup?.name ?? ep.paragraphStyleId.replace(/^ParagraphStyle\//, '');
      // Real InDesign maps IDML forced line breaks (\u2028) to \n in story.contents
      return {
        text: ep.text.replace(/\u2028/g, '\n'),
        styleName,
        fontFamily: styleLookup?.appliedFont ?? null,
        pointSize: styleLookup?.pointSize ?? null,
        leading: styleLookup?.leading ?? null,
      };
    });
    stories.push({
      selfId: storySelf,
      name: storyTitle,
      paragraphs,
    });
  }

  return {
    horizontalUnits,
    verticalUnits,
    fonts,
    styles,
    spreads,
    stories,
  };
}

function buildUnicodeMultiPagePdf(pagesText: string[]): Buffer {
  const toUnicodeCMap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
2 beginbfrange
<0000> <FEFE> <0000>
<FF00> <FFFF> <FF00>
endbfrange
1 beginbfchar
<FEFF> <>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;

  const objs: string[] = [];
  const addObj = (body: string): number => {
    objs.push(body);
    return objs.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const toUnicodeId = addObj(
    `<< /Length ${Buffer.byteLength(toUnicodeCMap, 'latin1')} >>\nstream\n${toUnicodeCMap}\nendstream`,
  );
  const cidFontId = addObj(
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /FolioWeaveUnicode /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 >>',
  );
  const fontId = addObj(
    `<< /Type /Font /Subtype /Type0 /BaseFont /FolioWeaveUnicode /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`,
  );

  const wrapLine = (text: string, maxChars = 75): string[] => {
    if (text.length <= maxChars) return [text];
    const words = text.split(/( +)/);
    const out: string[] = [];
    let current = '';
    for (const part of words) {
      if (current.length + part.length > maxChars && current.length > 0) {
        out.push(current);
        current = part.trimStart();
      } else {
        current += part;
      }
    }
    if (current.length > 0) out.push(current);
    return out;
  };

  const pageIds: number[] = [];
  for (const rawPageText of pagesText) {
    const rawLines = rawPageText.split(/\r?\n/);
    const lines = rawLines.flatMap((line) => wrapLine(line, 75));
    const ops = ['BT', '/F1 8 Tf', '36 810 Td', '10 TL'];
    for (const line of lines) {
      let hex = 'FEFF';
      for (let i = 0; i < line.length; i += 1) {
        hex += line.charCodeAt(i).toString(16).padStart(4, '0');
      }
      ops.push(`<${hex}> Tj T*`);
    }
    ops.push('ET');
    const streamStr = ops.join('\n');
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(streamStr, 'latin1')} >>\nstream\n${streamStr}\nendstream`,
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> /MediaBox [0 0 595.28 841.89] /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export function createMockExtendScriptHost(
  initialDocs: any[] = [],
  modalState = false,
  options: MockExtendScriptHostOptions = {},
) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'fw-jsx-test-vm-'));
  const files = new Map<string, string>();
  const savedInddBlueprints = new Map<string, DocumentBlueprint>();
  const documents = [...initialDocs];
  let currentFaults: MockExtendScriptFaultInjection = { ...(options.faults ?? {}) };
  let nextDomId = 10000;
  let nextDocId = 42;

  const allocDomId = () => {
    nextDomId += 1;
    return nextDomId;
  };
  const allocDocId = () => {
    const id = nextDocId;
    nextDocId += 1;
    return id;
  };

  class MockFile {
    readonly fsName: string;
    encoding = 'UTF-8';
    lineFeed = 'Unix';
    private mode: 'r' | 'w' | null = null;
    constructor(inputPath: string | MockFile) {
      this.fsName = typeof inputPath === 'string' ? inputPath : inputPath.fsName;
    }
    get exists(): boolean {
      return files.has(this.fsName) || existsSync(this.fsName);
    }
    open(mode: 'r' | 'w'): boolean {
      this.mode = mode;
      return true;
    }
    read(): string {
      if (files.has(this.fsName)) return files.get(this.fsName) ?? '';
      try {
        return readFileSync(this.fsName, 'utf8');
      } catch {
        return '';
      }
    }
    write(content: string): void {
      files.set(this.fsName, content);
      try {
        writeFileSync(this.fsName, content, 'utf8');
      } catch {
        // Ignore in memory-only test paths
      }
    }
    close(): void {
      this.mode = null;
    }
  }

  function makeCollection<T>(items: T[], startId = 1000) {
    let currentId = startId;
    return {
      get length() {
        return items.length;
      },
      item(index: number) {
        return items[index];
      },
      itemByName(name: string) {
        return items.find((it: any) => it && (it as any).name === name);
      },
      itemByID(id: number) {
        return items.find((it: any) => it && (it as any).id === id);
      },
      add(props?: { name?: string }) {
        currentId += 1;
        const item = { id: currentId, name: props?.name ?? `Item-${currentId}`, isValid: true } as unknown as T;
        items.push(item);
        return item;
      },
    };
  }

  const pdfExportPresets = [
    { name: '[High Quality Print]', isValid: true },
    { name: '[Press Quality]', isValid: true },
  ];

  const defaultFonts = [
    { name: 'Fraunces-Regular', fontFamily: 'Fraunces', postScriptName: 'Fraunces-Regular', status: 1718841198 },
    { name: 'SourceSerif4-Regular', fontFamily: 'Source Serif 4', postScriptName: 'SourceSerif4-Regular', status: 1718841198 },
  ];

  function stageMatches(targetStage: MockFaultStage | null | undefined, docStage: 'pre-save' | 'post-reopen'): boolean {
    if (!targetStage) return false;
    return targetStage === 'always' || targetStage === docStage;
  }

  function buildDocFromBlueprint(
    blueprint: DocumentBlueprint,
    docName: string,
    docStage: 'pre-save' | 'post-reopen',
    openedInddPath: string | null,
  ) {
    const paragraphStyles: any[] = [
      { id: allocDomId(), name: '[No Paragraph Style]', isValid: true },
      { id: allocDomId(), name: '[Basic Paragraph]', isValid: true },
    ];
    const styleObjByName = new Map<string, any>();
    for (const st of blueprint.styles) {
      const styleObj = {
        id: allocDomId(),
        name: st.name,
        appliedFont: st.appliedFont,
        pointSize: st.pointSize,
        leading: st.leading,
        isValid: true,
      };
      paragraphStyles.push(styleObj);
      styleObjByName.set(st.name, styleObj);
      styleObjByName.set(st.selfId, styleObj);
    }

    const characterStyles: any[] = [{ id: allocDomId(), name: '[None]', isValid: true }];
    const objectStyles: any[] = [
      { id: allocDomId(), name: '[None]', isValid: true },
      { id: allocDomId(), name: '[Normal Text Frame]', isValid: true },
    ];
    const links: any[] = [];

    const docFonts = blueprint.fonts.map((f) => {
      const forcedMissing = currentFaults.missingFonts?.some((mf) => {
        const low = mf.toLowerCase();
        return (
          f.fontFamily.toLowerCase() === low ||
          f.name.toLowerCase() === low ||
          f.postScriptName.toLowerCase() === low
        );
      });
      return {
        name: f.name,
        fontFamily: f.fontFamily,
        postScriptName: f.postScriptName,
        status: f.installed && !forcedMissing ? 1718841198 : 1718841199,
      };
    });
    if (currentFaults.missingFonts) {
      for (const mf of currentFaults.missingFonts) {
        const low = mf.toLowerCase();
        const exists = docFonts.some(
          (f) =>
            f.fontFamily.toLowerCase() === low ||
            f.name.toLowerCase() === low ||
            f.postScriptName.toLowerCase() === low,
        );
        if (!exists) {
          docFonts.push({
            name: mf,
            fontFamily: mf,
            postScriptName: mf,
            status: 1718841199,
          });
        }
      }
    }

    const storyObjects: any[] = [];
    const storyBySelf = new Map<string, any>();
    for (let si = 0; si < blueprint.stories.length; si += 1) {
      const sp = blueprint.stories[si]!;
      const storyId = allocDomId();
      const parasSpec = sp.paragraphs.map((p) => ({ ...p }));

      if (si === 0 && currentFaults.storyTextMutation && stageMatches(currentFaults.storyTextMutation.stage ?? 'always', docStage)) {
        if (currentFaults.storyTextMutation.replaceWith !== undefined && parasSpec.length > 0) {
          parasSpec[0]!.text = currentFaults.storyTextMutation.replaceWith;
        }
        if (currentFaults.storyTextMutation.append !== undefined && parasSpec.length > 0) {
          parasSpec[parasSpec.length - 1]!.text += currentFaults.storyTextMutation.append;
        }
      }

      const typoFaultActive = stageMatches(currentFaults.faultStage ?? currentFaults.oversetStage ?? 'always', docStage);
      const storyParagraphs: any[] = parasSpec.map((p, pi) => {
        const pStyleObj = styleObjByName.get(p.styleName) ?? paragraphStyles[1];
        const fontName = p.fontFamily ?? pStyleObj?.appliedFont ?? 'Georgia';
        const isNullStyle = si === 0 && typoFaultActive && currentFaults.nullParagraphStyleIndex === pi;
        const isNullPt = si === 0 && typoFaultActive && currentFaults.nullPointSizeIndex === pi;
        const isNullLead = si === 0 && typoFaultActive && currentFaults.nullLeadingIndex === pi;
        const isAlteredPt = si === 0 && typoFaultActive && currentFaults.alteredPointSize?.index === pi;
        return {
          appliedParagraphStyle: isNullStyle ? null : pStyleObj,
          appliedFont: { fontFamily: fontName, name: fontName },
          pointSize: isNullPt
            ? null
            : isAlteredPt
              ? currentFaults.alteredPointSize!.pointSize
              : (p.pointSize ?? pStyleObj?.pointSize ?? 10),
          leading: isNullLead ? 'AUTO' : (p.leading ?? pStyleObj?.leading ?? 14),
          contents: p.text,
        };
      });

      const storyContainers: any[] = [];
      let internalText = parasSpec.map((p) => p.text).join('\r');
      const storyObj: any = {
        id: storyId,
        index: si,
        name: sp.name,
        isValid: true,
        overflows: si === 0 && typoFaultActive && currentFaults.nonBooleanStoryOverset ? undefined : false,
        get contents() {
          return internalText;
        },
        set contents(val: string) {
          internalText = val;
          storyParagraphs.length = 0;
          if (val.length > 0) {
            for (const line of val.split('\r')) {
              storyParagraphs.push({
                appliedParagraphStyle: paragraphStyles[1],
                appliedFont: { fontFamily: 'Georgia', name: 'Georgia' },
                pointSize: 10,
                leading: 14,
                contents: line,
              });
            }
          }
        },
        get characters() {
          return { length: internalText.length };
        },
        get paragraphs() {
          return {
            length: storyParagraphs.length,
            item(idx: number) {
              if (idx < 0) return storyParagraphs[storyParagraphs.length + idx];
              return storyParagraphs[idx];
            },
          };
        },
        get textContainers() {
          return storyContainers;
        },
        insertionPoints: {
          item(_idx: number) {
            return {
              set contents(textToAppend: string) {
                internalText += textToAppend;
              },
            };
          },
        },
        textStyleRanges: makeCollection([{ appliedCharacterStyle: characterStyles[0] }]),
      };
      storyObjects.push(storyObj);
      storyBySelf.set(sp.selfId, storyObj);
    }

    const spreadObjects: any[] = [];
    const pageObjects: any[] = [];
    const frameObjects: any[] = [];
    const frameBySelf = new Map<string, { frameObj: any; spec: ParsedFrameSpec }>();

    for (let spi = 0; spi < blueprint.spreads.length; spi += 1) {
      const spSpec = blueprint.spreads[spi]!;
      const spreadPages: any[] = [];
      const spreadObj: any = {
        id: allocDomId(),
        index: spi,
        pages: makeCollection(spreadPages),
      };
      spreadObjects.push(spreadObj);

      const pageBySelf = new Map<string, any>();
      for (const pgSpec of spSpec.pages) {
        const pgObj = {
          id: allocDomId(),
          index: pageObjects.length,
          name: pgSpec.name,
          parent: spreadObj,
          bounds: [...pgSpec.bounds] as [number, number, number, number],
          appliedMaster: { id: allocDomId(), name: 'A-Master' },
          textFrames: makeCollection([]),
        };
        spreadPages.push(pgObj);
        pageObjects.push(pgObj);
        pageBySelf.set(pgSpec.selfId, pgObj);
      }

      for (const frSpec of spSpec.frames) {
        const ownerStory = frSpec.parentStoryId ? (storyBySelf.get(frSpec.parentStoryId) ?? null) : null;
        const ownerPage = frSpec.pageSelfId ? (pageBySelf.get(frSpec.pageSelfId) ?? null) : null;
        const frameObj: any = {
          id: allocDomId(),
          name: frSpec.name,
          geometricBounds: [...frSpec.bounds] as [number, number, number, number],
          visible: frSpec.visible,
          previousTextFrame: null,
          nextTextFrame: null,
          overflows: false,
          overridden: false,
          appliedObjectStyle: objectStyles[1],
          parentStory: ownerStory,
          parentPage: ownerPage,
          parent: spreadObj,
          textFramePreferences: {
            textColumnCount: frSpec.columnCount,
          },
          get characters() {
            return { length: ownerStory ? ownerStory.characters.length : 0 };
          },
          get contents() {
            return ownerStory ? ownerStory.contents : '';
          },
          set contents(v: string) {
            if (ownerStory) ownerStory.contents = v;
          },
        };
        frameObjects.push(frameObj);
        frameBySelf.set(frSpec.selfId, { frameObj, spec: frSpec });
      }
    }

    // Wire linked TextFrame chain
    for (const { frameObj, spec } of frameBySelf.values()) {
      frameObj.previousTextFrame = spec.previousFrameSelf
        ? (frameBySelf.get(spec.previousFrameSelf)?.frameObj ?? null)
        : null;
      frameObj.nextTextFrame = spec.nextFrameSelf
        ? (frameBySelf.get(spec.nextFrameSelf)?.frameObj ?? null)
        : null;
    }

    // Populate story.textContainers in chain order
    const containerFaultActive = stageMatches(currentFaults.faultStage ?? currentFaults.oversetStage ?? 'always', docStage);
    for (let si = 0; si < storyObjects.length; si += 1) {
      const storyObj = storyObjects[si]!;
      const ownFrames = frameObjects.filter((f) => f.parentStory === storyObj);
      const head = ownFrames.find((f) => f.previousTextFrame === null);
      const ordered: any[] = [];
      const seen = new Set<any>();
      let cur = head ?? ownFrames[0];
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        ordered.push(cur);
        cur = cur.nextTextFrame;
      }
      for (const f of ownFrames) {
        if (!seen.has(f)) ordered.push(f);
      }
      if (si === 0 && containerFaultActive && currentFaults.containerFrameOrderMismatch && ordered.length >= 2) {
        ordered.reverse();
      }
      storyObj.textContainers.push(...ordered);
    }

    if (
      containerFaultActive &&
      currentFaults.nonBooleanFrameOversetIndex !== undefined &&
      frameObjects[currentFaults.nonBooleanFrameOversetIndex]
    ) {
      frameObjects[currentFaults.nonBooleanFrameOversetIndex].overflows = undefined;
    }

    // Apply stage-specific structural / layout faults
    if (stageMatches(currentFaults.oversetStage, docStage) && frameObjects.length > 0) {
      const primaryStory = storyObjects[0];
      const storyFrames = primaryStory?.textContainers?.length > 0 ? primaryStory.textContainers : frameObjects;
      const idx = currentFaults.oversetFrameIndex ?? storyFrames.length - 1;
      const targetFrame = storyFrames[Math.max(0, Math.min(idx, storyFrames.length - 1))];
      if (targetFrame) {
        targetFrame.overflows = true;
        if (targetFrame.parentStory) targetFrame.parentStory.overflows = true;
      }
    }

    if (currentFaults.breakFrameChain && stageMatches(currentFaults.breakFrameChain.stage ?? 'always', docStage)) {
      const idx = currentFaults.breakFrameChain.frameIndex ?? 0;
      const targetFrame = frameObjects[idx];
      if (targetFrame) {
        targetFrame.nextTextFrame = null;
      }
    }

    if (currentFaults.frameBoundsDrift && stageMatches(currentFaults.frameBoundsDrift.stage ?? 'always', docStage)) {
      const idx = currentFaults.frameBoundsDrift.frameIndex ?? 0;
      const delta = currentFaults.frameBoundsDrift.deltaPt ?? 5;
      const targetFrame = frameObjects[idx];
      if (targetFrame) {
        targetFrame.geometricBounds = [
          targetFrame.geometricBounds[0],
          targetFrame.geometricBounds[1],
          targetFrame.geometricBounds[2] + delta,
          targetFrame.geometricBounds[3],
        ];
      }
    }

    const doc: any = {
          // VM models synchronous text changes and injected overset faults, never physical layout.
          recompose() {
            if (!this.stories.length) throw new Error('invalid-recomposition-target');
            this.recompositionCount=(this.recompositionCount??0)+1;
          },
      id: allocDocId(),
      name: docName,
      fullName: openedInddPath ? new MockFile(openedInddPath) : null,
      filePath: openedInddPath ? new MockFile(path.dirname(openedInddPath)) : null,
      saved: Boolean(openedInddPath),
      modified: false,
      _isIdmlModel: true,
      _blueprint: blueprint,
      fonts: makeCollection(docFonts),
      viewPreferences: {
        horizontalMeasurementUnits: blueprint.horizontalUnits,
        verticalMeasurementUnits: blueprint.verticalUnits,
      },
      textPreferences: {
        typographersQuotes: true,
      },
      spreads: makeCollection(spreadObjects),
      pages: makeCollection(pageObjects),
      textFrames: makeCollection(frameObjects),
      stories: makeCollection(storyObjects),
      paragraphStyles: makeCollection(paragraphStyles),
      characterStyles: makeCollection(characterStyles),
      objectStyles: makeCollection(objectStyles),
      links: makeCollection(links),
      save(targetFile: MockFile) {
        this.name = path.basename(targetFile.fsName);
        this.fullName = new MockFile(targetFile.fsName);
        this.filePath = new MockFile(path.dirname(targetFile.fsName));
        this.saved = true;
        this.modified = false;
        const snapshot: DocumentBlueprint = JSON.parse(JSON.stringify(blueprint));
        savedInddBlueprints.set(targetFile.fsName, snapshot);
        const payload = `FOLIOWEAVE-MOCK-INDD-V1\n${JSON.stringify(snapshot)}`;
        files.set(targetFile.fsName, payload);
        writeFileSync(targetFile.fsName, payload, 'utf8');
      },
      exportFile(_format: any, targetFile: MockFile, _showingOptions: boolean, _preset: any) {
        if (currentFaults.corruptPdfBytes !== undefined) {
          files.set(targetFile.fsName, currentFaults.corruptPdfBytes);
          writeFileSync(targetFile.fsName, currentFaults.corruptPdfBytes, 'utf8');
          return;
        }
        const totalPages = currentFaults.pdfPageCountOverride ?? Math.max(1, pageObjects.length);
        const primaryStory = storyObjects[0];
        const rawParas: string[] = primaryStory
          ? Array.from({ length: primaryStory.paragraphs.length }, (_, idx) => String(primaryStory.paragraphs.item(idx).contents))
          : ['FolioWeave Multi-Page Proof'];
        const omitSet = new Set(currentFaults.omitPdfParagraphIndices ?? []);
        const activeParas = rawParas.filter((_, idx) => !omitSet.has(idx));

        const pagesText: string[] = [];
        for (let p = 0; p < totalPages; p += 1) {
          const start = Math.floor((p * activeParas.length) / totalPages);
          const end = Math.floor(((p + 1) * activeParas.length) / totalPages);
          const slice = activeParas.slice(start, end);
          pagesText.push(slice.join('\n'));
        }
        const pdfBuf = buildUnicodeMultiPagePdf(pagesText);
        files.set(targetFile.fsName, pdfBuf.toString('latin1'));
        writeFileSync(targetFile.fsName, pdfBuf);
      },
      close(_saveOptions?: string) {
        const idx = documents.indexOf(this);
        if (idx >= 0) documents.splice(idx, 1);
      },
    };

    documents.push(doc);
    return doc;
  }

  const app = {
    get name() {
      return currentFaults.appName ?? options.appName ?? 'Adobe InDesign';
    },
    get version() {
      return currentFaults.appVersion ?? options.appVersion ?? '21.6.0.57';
    },
    modalState,
    scriptPreferences: {
      userInteractionLevel: 'INTERACT_WITH_ALL',
    },
    pdfExportPresets: makeCollection(pdfExportPresets),
    fonts: makeCollection(defaultFonts),
    documents: {
      get length() {
        return documents.length;
      },
      item(index: number) {
        return documents[index];
      },
      add(_showingWindow?: boolean) {
        const paragraphStyles: any[] = [
          { id: 101, name: '[No Paragraph Style]', isValid: true },
          { id: 102, name: '[Basic Paragraph]', isValid: true },
          { id: 103, name: 'Baslik_Ana', isValid: true },
          { id: 104, name: 'Govde_Metin', isValid: true },
        ];
        const characterStyles: any[] = [{ id: 201, name: '[None]', isValid: true }];
        const objectStyles: any[] = [
          { id: 301, name: '[None]', isValid: true },
          { id: 302, name: '[Normal Text Frame]', isValid: true },
        ];
        const textFrames: any[] = [];
        const stories: any[] = [];
        const links: any[] = [];

        function createStoryAndFrame(props?: Record<string, any>) {
          let internalText = '';
          const storyParagraphs: any[] = [];
          const storyId = props?.storyId ?? 401;
          const frameId = props?.frameId ?? 501;

          const story: any = {
            id: storyId,
            index: stories.length,
            isValid: true,
            overflows: false,
            get contents() {
              return internalText;
            },
            set contents(val: string) {
              internalText = val;
              storyParagraphs.length = 0;
              if (val.length > 0) {
                const paras = val.split('\r');
                for (const p of paras) {
                  storyParagraphs.push({
                    appliedParagraphStyle: paragraphStyles[1],
                    contents: p,
                  });
                }
              }
            },
            get characters() {
              return { length: internalText.length };
            },
            get paragraphs() {
              return {
                length: storyParagraphs.length,
                item(idx: number) {
                  if (idx < 0) return storyParagraphs[storyParagraphs.length + idx];
                  return storyParagraphs[idx];
                },
              };
            },
            get textContainers() {
              return textFrames;
            },
            insertionPoints: {
              item(_idx: number) {
                return {
                  set contents(textToAppend: string) {
                    internalText += textToAppend;
                    const paras = internalText.split('\r');
                    storyParagraphs.length = 0;
                    for (const p of paras) {
                      storyParagraphs.push({
                        appliedParagraphStyle: paragraphStyles[1],
                        contents: p,
                      });
                    }
                  },
                };
              },
            },
            textStyleRanges: makeCollection([{ appliedCharacterStyle: characterStyles[0] }]),
          };
          stories.push(story);

          const frame: any = {
            id: frameId,
            name: props?.name ?? 'MainFrame',
            geometricBounds: props?.geometricBounds ?? [36, 36, 180, 324],
            visible: true,
            previousTextFrame: null,
            nextTextFrame: null,
            overflows: false,
            overridden: false,
            appliedObjectStyle: objectStyles[1],
            parentStory: story,
            get contents() {
              return story.contents;
            },
            set contents(v: string) {
              story.contents = v;
            },
          };
          textFrames.push(frame);
          return frame;
        }

        createStoryAndFrame();

        const pageTextFrames = {
          ...makeCollection(textFrames),
          add(_layer?: any, _at?: any, _ref?: any, props?: any) {
            const actualProps = props ?? _layer ?? {};
            return createStoryAndFrame(actualProps);
          },
        };

        const page = {
          id: 210,
          index: 0,
          name: '1',
          bounds: [0, 0, 792, 612],
          appliedMaster: { id: 190, name: 'A-Master' },
          textFrames: pageTextFrames,
        };

        const spread = {
          id: 110,
          index: 0,
          pages: makeCollection([page]),
        };

        const doc: any = {
          // VM models synchronous text changes and injected overset faults, never physical layout.
          recompose() {
            if (!this.stories.length) throw new Error('invalid-recomposition-target');
            this.recompositionCount=(this.recompositionCount??0)+1;
          },
          id: allocDocId(),
          name: 'Untitled-1',
          fullName: null,
          filePath: null,
          saved: false,
          modified: true,
          fonts: makeCollection(defaultFonts),
          viewPreferences: {
            horizontalMeasurementUnits: 'POINTS',
            verticalMeasurementUnits: 'POINTS',
          },
          textPreferences: {
            typographersQuotes: true,
          },
          spreads: makeCollection([spread]),
          pages: makeCollection([page]),
          textFrames: makeCollection(textFrames),
          stories: makeCollection(stories),
          paragraphStyles: makeCollection(paragraphStyles),
          characterStyles: makeCollection(characterStyles),
          objectStyles: makeCollection(objectStyles),
          links: makeCollection(links),
          save(targetFile: MockFile) {
            this.name = path.basename(targetFile.fsName);
            this.fullName = new MockFile(targetFile.fsName);
            this.filePath = new MockFile(path.dirname(targetFile.fsName));
            this.saved = true;
            this.modified = false;
            files.set(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST');
            writeFileSync(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST', 'utf8');
          },
          exportFile(_format: any, targetFile: MockFile, _showingOptions: boolean, _preset: any) {
            files.set(targetFile.fsName, '%PDF-1.4\n%FolioWeave-Proof\n%%EOF');
            writeFileSync(targetFile.fsName, '%PDF-1.4\n%FolioWeave-Proof\n%%EOF', 'utf8');
          },
          close(_saveOptions?: string) {
            const idx = documents.indexOf(this);
            if (idx >= 0) documents.splice(idx, 1);
          },
        };

        documents.push(doc);
        return doc;
      },
    },
    open(file: MockFile) {
      const targetPath = file.fsName;
      if (targetPath.toLowerCase().endsWith('.idml')) {
        const idmlBytes = readFileSync(targetPath);
        const blueprint = parseIdmlBufferToBlueprintSync(idmlBytes);
        return buildDocFromBlueprint(blueprint, path.basename(targetPath), 'pre-save', null);
      }

      const cachedBlueprint = savedInddBlueprints.get(targetPath);
      if (cachedBlueprint) {
        return buildDocFromBlueprint(cachedBlueprint, path.basename(targetPath), 'post-reopen', targetPath);
      }

      try {
        const rawDisk = files.get(targetPath) ?? readFileSync(targetPath, 'utf8');
        if (rawDisk.startsWith('FOLIOWEAVE-MOCK-INDD-V1\n')) {
          const parsed = JSON.parse(rawDisk.slice('FOLIOWEAVE-MOCK-INDD-V1\n'.length)) as DocumentBlueprint;
          return buildDocFromBlueprint(parsed, path.basename(targetPath), 'post-reopen', targetPath);
        }
      } catch {
        // Fall through to legacy single-page INDD mock
      }

      const doc = app.documents.add();
      doc.name = path.basename(targetPath);
      doc.fullName = new MockFile(targetPath);
      doc.filePath = new MockFile(path.dirname(targetPath));
      doc.saved = true;
      doc.modified = false;
      return doc;
    },
  };

  async function runDispatch(input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> {
    const stepSlug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paramsPath = path.join(input.runDir, `${stepSlug}-params.json`);
    const resultPath = path.join(input.runDir, `${stepSlug}-result.json`);
    const heartbeatPath = path.join(input.runDir, `${stepSlug}-heartbeat.json`);
    const bootstrapPath = path.join(input.runDir, `${stepSlug}-bootstrap.jsx`);

    await mkdir(input.runDir, { recursive: true });
    const paramsText = JSON.stringify(input.params, null, 2);
    files.set(paramsPath, paramsText);
    await writeFile(paramsPath, paramsText, { mode: 0o600 });
    await writeFile(bootstrapPath, '// mock bootstrap\n', { mode: 0o600 });

    const sandbox = {
      __FW_PARAMS_PATH: paramsPath,
      __FW_RESULT_PATH: resultPath,
      __FW_HEARTBEAT_PATH: heartbeatPath,
      app,
      File: MockFile,
      UserInteractionLevels: { NEVER_INTERACT: 'NEVER_INTERACT' },
      MeasurementUnits: { POINTS: 'POINTS' },
      SaveOptions: { NO: 'NO' },
      ExportFormat: { PDF_TYPE: 'PDF_TYPE' },
      FontStatus: { INSTALLED: 1718841198 },
      NothingEnum: { NOTHING: Symbol('NOTHING') },
      Date,
      Math,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      Error,
      isNaN,
      isFinite,
    };

    const stdout = String(runInNewContext(jsxSource, sandbox, { timeout: 2000 }));
    const resultJson = files.get(resultPath) ?? '';
    const parsedResult = JSON.parse(resultJson) as Record<string, any>;
    return {
      stdout,
      resultJson,
      parsedResult,
      durationMs: 12,
      paramsPath,
      resultPath,
      bootstrapPath,
      heartbeatPath,
    };
  }

  function setFaults(faults: MockExtendScriptFaultInjection) {
    currentFaults = { ...faults };
  }

  function cleanup() {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }

  return {
    app,
    documents,
    tempRoot,
    runDispatch,
    setFaults,
    cleanup,
  };
}
