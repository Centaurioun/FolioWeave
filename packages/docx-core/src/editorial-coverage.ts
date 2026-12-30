import { createHash } from 'node:crypto';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../idml-core/src/index.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';
import { getAttr, getChildren, getTagName, type OrderedXmlNode } from './ooxml-traversal.ts';
import type { DocxFidelityBlock } from './compiler/ir-types.ts';

const features = {
  'w:comment': 'comment', 'w:commentReference': 'comment_anchor', 'w:commentRangeStart': 'comment_range',
  'w:txbxContent': 'text_box', 'w:altChunk': 'external_content', 'w:object': 'embedded_object',
  'w:subDoc': 'external_content', 'w:contentPart': 'embedded_object', 'w:pict': 'legacy_graphic',
  'w:sdt': 'content_control', 'w:smartTag': 'smart_tag', 'w:customXml': 'custom_xml',
  'w:moveFrom': 'tracked_move', 'w:moveTo': 'tracked_move', 'w:del': 'deletion', 'w:ins': 'insertion',
  'w:rPrChange': 'tracked_format', 'w:pPrChange': 'tracked_format', 'w:tblPrChange': 'tracked_format',
  'w:sectPrChange': 'tracked_format', 'w:trPrChange': 'tracked_format', 'w:tcPrChange': 'tracked_format',
  'w:tblGridChange': 'tracked_format', 'w:tblPrExChange': 'tracked_format', 'w:numberingChange': 'tracked_format',
  'w:cellIns': 'insertion', 'w:cellDel': 'deletion', 'w:cellMerge': 'tracked_format',
  'w:moveFromRangeStart': 'tracked_move', 'w:moveToRangeStart': 'tracked_move',
  'w:moveFromRangeEnd': 'tracked_move', 'w:moveToRangeEnd': 'tracked_move',
  'w:delText': 'deleted_text', 'w:delInstrText': 'deleted_field', 'w:numPr': 'numbering',
  'w:sym': 'symbol', 'w:ptab': 'positioned_tab', 'w:vanish': 'hidden_text', 'w:webHidden': 'hidden_text',
  'w:specVanish': 'hidden_text', 'w:ruby': 'ruby', 'w:fldSimple': 'field', 'w:fldChar': 'field_boundary',
  'w:instrText': 'field_instruction', 'w:hyperlink': 'hyperlink', 'w:footnoteReference': 'footnote',
  'w:endnoteReference': 'endnote', 'w:tbl': 'table', 'w:drawing': 'drawing',
  'w:footnoteRef': 'note_marker', 'w:endnoteRef': 'note_marker', 'w:pgNum': 'page_number',
  'mc:AlternateContent': 'alternate_content', 'm:oMath': 'equation', 'm:oMathPara': 'equation_paragraph',
  'o:OLEObject': 'embedded_object', 'w:headerReference': 'header_reference', 'w:footerReference': 'footer_reference',
  'w:separator': 'note_separator', 'w:continuationSeparator': 'note_separator',
} as const;
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const main = 'word/document.xml';
const wordNamespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function emptyBibliography(xml:string, path:string) {
  const roots=parseSafeDocxXml<OrderedXmlNode[]>(xml,path).filter(n=>getTagName(n)!=='?xml');
  if(roots.length!==1 || getTagName(roots[0])!=='b:Sources') return false;
  const attrs=roots[0][':@']??{};
  return attrs['@_xmlns:b']==='http://schemas.openxmlformats.org/officeDocument/2006/bibliography' &&
    Object.keys(attrs).every(k=>['@_xmlns:b','@_SelectedStyle','@_StyleName','@_Version','@_xmlns'].includes(k)) &&
    getChildren(roots[0]).every(n=>'#text' in n && !String(n['#text']).trim());
}

export async function editorialCoverage(bytes: Buffer, blocks: readonly DocxFidelityBlock[]) {
  const { entries } = await loadAndValidateZipArchive(bytes, { archiveLabel: 'DOCX',
    maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120 });
  const xml = scanArchiveXmlEntries(entries);
  const findings = new Map<string, { kind: string; part: string; count: number; positions: number[] }>();
  function flag(kind: string, part: string, position = 0) {
    const key = part + '/' + kind;
    const row = findings.get(key) ?? { kind, part, count: 0, positions: [] as number[] };
    row.count++;
    if (position && row.positions.length < 12 && !row.positions.includes(position)) row.positions.push(position);
    findings.set(key, row);
  }
  const paragraphs: Array<{ position: number; sha256: string; codePoints: number; tabs: number;
    breaks: number; spaces: number; nonbreakingSpaces: number; matchesCompiler: boolean }> = [];
  const reviewFragments: Array<{ part: string; position: number | null; kind: string; text: string }> = [];
  let captured = 0, omittedFragments = 0;
  function capture(node: OrderedXmlNode, kind: string, part: string, position: number) {
    if (captured >= 2000000 || reviewFragments.length >= 10000) { omittedFragments++; return; }
    const parts: string[] = [];
    function collect(current: OrderedXmlNode) {
      const name = getTagName(current);
      if (name === 'w:tab') parts.push('\t');
      if (name === 'w:br' || name === 'w:cr') parts.push('\n');
      for (const child of getChildren(current)) {
        if ('#text' in child) {
          if (name === 'w:t' || name === 'm:t' || name === 'w:delText') parts.push(String(child['#text']));
        } else collect(child);
      }
      if (name === 'w:p') parts.push('\n');
    }
    collect(node);
    const text = parts.join('');
    if (captured + text.length > 2000000) { omittedFragments++; return; }
    captured += text.length;
    reviewFragments.push({ part, position: position || null, kind, text });
  }
  let visited = 0;
  const usedStyles = new Map<string, number>();
  const styles = new Map<string, { base: string | null; features: string[] }>();
  function walk(node: OrderedXmlNode, part: string, position: number, text?: string[]) {
    if (++visited > 500000) throw new Error('EDITORIAL_XML_NODE_LIMIT');
    const tag = getTagName(node);
    if (!tag) return;
    if (node[':@']?.['@_xmlns:w'] && node[':@']['@_xmlns:w'] !== wordNamespace) flag('namespace', part, position);
    if (Object.hasOwn(features, tag)) {
      const kind = features[tag as keyof typeof features];
      flag(kind, part, position);
      if (kind === 'text_box' || kind === 'equation' || kind === 'comment' || kind === 'content_control') {
        capture(node, kind, part, position);
      }
    }
    if (tag === 'w:vertAlign') {
      const value = getAttr(node, 'w:val');
      if (value !== 'baseline') flag(value === 'superscript' || value === 'subscript' ? value : 'vertical_position', part, position);
    }
    if (tag === 'w:pStyle' || tag === 'w:rStyle') {
      const id = getAttr(node, 'w:val');
      if (id && !usedStyles.has(id)) usedStyles.set(id, position);
    }
    if (tag === 'w:t') {
      for (const child of getChildren(node)) {
        if ('#text' in child) text?.push(String(child['#text']));
        else flag('nested_text', part, position);
      }
      return;
    }
    if (tag === 'w:tab') text?.push('\t');
    if (tag === 'w:cr' || tag === 'w:br') {
      const type = getAttr(node, 'w:type');
      if (type && type !== 'textWrapping') flag('layout_break', part, position);
      text?.push('\n');
    }
    if (tag === 'w:noBreakHyphen') text?.push('\u2011');
    if (tag === 'w:softHyphen') text?.push('\u00ad');
    const carriesText = tag !== 'w:pPr' && tag !== 'w:rPr' && tag !== 'w:sectPr';
    for (const child of getChildren(node)) walk(child, part, position, carriesText ? text : undefined);
  }
  const document = xml.get(main);
  if (!document) throw new Error('WORD_DOCUMENT_MISSING');
  const roots = parseSafeDocxXml<OrderedXmlNode[]>(document, main).filter(n => getTagName(n) === 'w:document');
  if (roots.length !== 1) throw new Error('WORD_DOCUMENT_AMBIGUOUS');
  if (roots[0][':@']?.['@_xmlns:w'] !== wordNamespace) flag('namespace', 'body');
  const bodies = getChildren(roots[0]).filter(n => getTagName(n) === 'w:body');
  if (bodies.length !== 1) throw new Error('WORD_BODY_AMBIGUOUS');
  let position = 0;
  for (const child of getChildren(bodies[0])) {
    const name = getTagName(child);
    if (!name) {
      if (String(child['#text'] ?? '').trim()) flag('unassigned_text', 'body');
      continue;
    }
    if (name === 'w:sectPr') { walk(child, 'body', 0); continue; }
    position++;
    const block = blocks[position - 1];
    if (name !== 'w:p') {
      if (name !== 'w:tbl') flag('unmapped_block', 'body', position);
      walk(child, 'body', position);
      continue;
    }
    const parts: string[] = [];
    walk(child, 'body', position, parts);
    const value = parts.join('');
    const matchesCompiler = block?.kind === 'paragraph' && block.text === value;
    if (!matchesCompiler) flag('source_text_mismatch', 'body', position);
    paragraphs.push({ position, sha256: hash(value), codePoints: Array.from(value).length,
      tabs: value.split('\t').length - 1, breaks: value.split('\n').length - 1,
      spaces: value.split(' ').length - 1, nonbreakingSpaces: value.split('\u00a0').length - 1, matchesCompiler });
  }
  if (position !== blocks.length) flag('source_block_count', 'body');
  for (const [path, content] of xml) {
    const match = /^word\/(header|footer|comments|footnotes|endnotes)\d*\.xml$/i.exec(path);
    if (!match) continue;
    const part = match[1].toLowerCase();
    for (const root of parseSafeDocxXml<OrderedXmlNode[]>(content, path)) {
      if (!getTagName(root)?.startsWith('w:')) continue;
      if (part === 'footnotes' || part === 'endnotes') {
        for (const note of getChildren(root)) {
          if (getTagName(note) !== (part === 'footnotes' ? 'w:footnote' : 'w:endnote')) continue;
          const type = getAttr(note, 'w:type');
          if (type === 'separator' || type === 'continuationSeparator') continue;
          flag('note_definition', part);
          walk(note, part, 0);
        }
      } else {
        if (part !== 'comments') {
          flag('separate_story', part);
          capture(root, 'separate_story', part, 0);
        }
        walk(root, part, 0);
      }
    }
  }
  const styleXml = xml.get('word/styles.xml');
  if (styleXml) {
    for (const root of parseSafeDocxXml<OrderedXmlNode[]>(styleXml, 'word/styles.xml')) {
      for (const style of getChildren(root)) {
        if (getTagName(style) !== 'w:style') continue;
        const id = getAttr(style, 'w:styleId');
        if (!id) continue;
        const children = getChildren(style);
        const parent = children.find(c => getTagName(c) === 'w:basedOn');
        const properties = children.filter(c => ['w:pPr', 'w:rPr'].includes(getTagName(c) ?? '')).flatMap(getChildren);
        const special = properties.flatMap(c => {
          const name = getTagName(c);
          const value = getAttr(c, 'w:val');
          if (name === 'w:numPr') return ['numbering'];
          if (name === 'w:vertAlign' && value !== 'baseline') return ['vertical_position'];
          if (name === 'w:vanish' && !['0','off','false'].includes(value ?? '')) return ['hidden_text'];
          return [];
        });
        if (styles.has(id)) flag('ambiguous_style', 'styles');
        styles.set(id, { base: parent ? getAttr(parent, 'w:val') : null, features: special });
        if (['1','true','on'].includes(getAttr(style, 'w:default') ?? '') &&
            ['paragraph','character'].includes(getAttr(style, 'w:type') ?? '') && !usedStyles.has(id)) usedStyles.set(id, 0);
      }
    }
    for (const [id, pos] of usedStyles) {
      const seen = new Set<string>();
      let key: string | null = id;
      while (key) {
        if (seen.has(key) || seen.size >= 64) { flag('style_cycle', 'styles', pos); break; }
        seen.add(key);
        const style = styles.get(key);
        if (!style) break;
        for (const kind of style.features) flag('inherited_' + kind, 'styles', pos);
        key = style.base;
      }
    }
  }
  for (const name of entries.keys()) {
    if (/^word\/embeddings\//i.test(name)) flag('attachment', 'package');
    if (/^word\/(?:activeX\/|vbaProject\.bin)/i.test(name)) flag('active_content', 'package');
    if (/^customXml\/item\d+\.xml$/i.test(name) && /bibliography/i.test(xml.get(name) ?? '') && !emptyBibliography(xml.get(name)!,name)) flag('bibliography', 'package');
  }
  return { sourceSha256: createHash('sha256').update(bytes).digest('hex'), bodyBlocks: position, paragraphs,
    reviewFragments, omittedFragments, findings: [...findings.values()], requiresReview: findings.size > 0, scope: 'word-source-only' as const };
}
