import { createHash } from 'node:crypto';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../packages/idml-core/src/index.ts';
import { parseSafeDocxXml } from '../../packages/docx-core/src/safe-xml-parser.ts';
import { getTagName, getChildren, type OrderedXmlNode } from '../../packages/docx-core/src/ooxml-traversal.ts';
import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import type { DocxFidelityCompilationResult } from '../../packages/docx-core/src/compiler/ir-types.ts';

const paragraph = new Set(['w:spacing', 'w:ind', 'w:jc', 'w:contextualSpacing', 'w:widowControl',
  'w:keepLines', 'w:keepNext', 'w:snapToGrid', 'w:adjustRightInd']);
const run = new Set(['w:rFonts', 'w:sz', 'w:szCs', 'w:lang', 'w:noProof', 'w:kern', 'w:color', 'w:spacing']);
const meta = new Set(['w:proofErr', 'w:lastRenderedPageBreak']);
const inline = new Set(['w:b', 'w:i', 'w:u', 'w:rStyle']);

export interface WordTransfer {
  sourceSha256: string;
  lossReportDigest: string;
  reviewDigest: string;
  properties: string[];
  blankPositions: number[];
  spacerStyleId: string | null;
}
export type WordTransferSet = ReadonlyMap<string, WordTransfer>;

export class TransferReviewRequired extends Error {
  constructor(readonly reason: 'word_structure'|'complex_script_format'|'bookmark'|'property'|'loss_accounting'|'paragraph_identity') {
    super('WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW');
  }
}
function refuse(reason: TransferReviewRequired['reason']='word_structure'): never {
  throw new TransferReviewRequired(reason);
}

function elements(parent: OrderedXmlNode) {
  return getChildren(parent).filter(node => {
    if (!('#text' in node)) return true;
    if (String(node['#text']).trim()) refuse();
    return false;
  });
}
function leaf(node: OrderedXmlNode) {
  if (getChildren(node).length) refuse();
}

function matchingScriptToggle(nodes:OrderedXmlNode[], tag:string) {
  const base=tag.slice(0,-2);
  for (const name of [base,tag]) {
    const matches=nodes.filter(n=>getTagName(n)===name);
    if(matches.length!==1) refuse('complex_script_format');
    const attrs=matches[0][':@']??{};
    if(Object.keys(attrs).some(k=>k!=='@_w:val') || !/^(1|true|on)$/.test(String(attrs['@_w:val']??'1')))
      refuse('complex_script_format');
  }
}

function cursorPair(start:OrderedXmlNode,end?:OrderedXmlNode) {
  if(!end || getTagName(end)!=='w:bookmarkEnd') refuse('bookmark');
  leaf(start);
  leaf(end);
  const a=start[':@']??{}, b=end[':@']??{};
  if(Object.keys(a).length!==2 || Object.keys(b).length!==1 || a['@_w:name']!=='_GoBack' ||
    !/^\d+$/.test(String(a['@_w:id'])) || a['@_w:id']!==b['@_w:id']) refuse('bookmark');
}

function exactAttributes(node:OrderedXmlNode, expected:Record<string,string>) {
  const attrs=node[':@']??{};
  return Object.keys(attrs).length===Object.keys(expected).length &&
    Object.entries(expected).every(([key,value])=>attrs['@_'+key]===value);
}

// Only expose known presentation choices for explicit template review.
// A colored highlight, right-to-left override or unknown tab leader remains a blocker.
function presentation(node:OrderedXmlNode,group:'paragraph'|'run',position:number) {
  const tag=getTagName(node);
  if(tag==='w:tabs' && group==='paragraph'){
    if(Object.keys(node[':@']??{}).length) refuse('property');
    const stops=elements(node);
    if(!stops.length || stops.length>12) refuse('property');
    const positions=stops.map(stop=>{
      leaf(stop);
      const pos=stop[':@']?.['@_w:pos']??'';
      if(getTagName(stop)!=='w:tab'||!/^\d{1,5}$/.test(pos)||
        !exactAttributes(stop,{'w:val':'left','w:pos':pos})) refuse('property');
      return pos;
    });
    return 'left-tab-stops-twips/'+positions.join(',');
  }
  leaf(node);
  if(tag==='w:shd' && exactAttributes(node,{'w:val':'clear','w:color':'auto','w:fill':'FFFFFF'}))
    return 'white-background';
  if(group==='run' && tag==='w14:ligatures' && exactAttributes(node,{'w14:val':'none'}))
    return 'ligatures-disabled';
  if(group==='paragraph'){
    if((tag==='w:autoSpaceDN'||tag==='w:autoSpaceDE') && exactAttributes(node,{'w:val':'0'}))
      return tag.slice(2)+'/disabled';
    const level=node[':@']?.['@_w:val']??'';
    if(tag==='w:outlineLvl' && /^[0-8]$/.test(level) && exactAttributes(node,{'w:val':level}))
      return 'outline/'+level+'/paragraph/'+position;
  }
  return null;
}

// A second, deliberately narrow Word grammar for editor-authorized template typography.
// Unsupported children never acquire permission through a recognized parent.
async function inspectTransferXml(bytes: Buffer) {
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX', maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120,
  });
  const xml = scanArchiveXmlEntries(entries).get('word/document.xml');
  if (!xml) refuse();
  const roots = parseSafeDocxXml<OrderedXmlNode[]>(xml, 'word/document.xml').filter(n => getTagName(n) === 'w:document');
  if (roots.length !== 1) refuse();
  const bodies = elements(roots[0]).filter(node => getTagName(node) === 'w:body');
  if (bodies.length !== 1) refuse();
  const allowed = new Set<string>();
  const properties = new Set<string>();
  const paragraphs: string[] = [];
  function inspectProperties(parent: OrderedXmlNode, group: 'run' | 'paragraph', paragraphMark = false) {
    for (const node of elements(parent)) {
      const tag = getTagName(node) ?? '';
      if (group === 'paragraph' && tag === 'w:rPr') {
        inspectProperties(node, 'run', true);
        allowed.add('paragraph-property:w:rPr');
        continue;
      }
      const choice=presentation(node,group,paragraphs.length+1);
      if(choice){
        if(!paragraphMark) allowed.add(group+'-property:'+tag);
        properties.add((paragraphMark?'paragraph-mark':group)+'/'+choice);
        if(properties.size>64) refuse('property');
        continue;
      }
      // A mark's formatting applies to the paragraph terminator, never to the authored runs.
      if (paragraphMark && ['w:b','w:i','w:bCs','w:iCs'].includes(tag)) {
        const attrs=node[':@']??{};
        const value=String(attrs['@_w:val']??'1');
        if (Object.keys(attrs).some(key=>key!=='@_w:val') || !/^(0|1|true|false|on|off)$/.test(value)) refuse();
        properties.add('paragraph-mark/'+tag.slice(2)+'/'+value);
        continue;
      }
      if (group==='run' && !paragraphMark && (tag==='w:bCs'||tag==='w:iCs')) {
        matchingScriptToggle(elements(parent),tag);
        allowed.add('run-property:'+tag);
        properties.add('run/'+tag.slice(2)+'/mirrored');
        continue;
      }
      if (group === 'paragraph' && tag === 'w:pStyle') continue;
      if (group === 'run' && !paragraphMark && inline.has(tag)) continue;
      if (!(group === 'paragraph' ? paragraph : run).has(tag)) refuse(['w:bCs','w:iCs'].includes(tag)?'complex_script_format':'property');
      if (!paragraphMark) allowed.add(group + '-property:' + tag);
      properties.add(group + '/' + tag.slice(2));
    }
  }
  for (const node of elements(bodies[0])) {
    if (getTagName(node) === 'w:sectPr') continue;
    if (getTagName(node) !== 'w:p') refuse();
    let text = '';
    const children=elements(node);
    for (let index=0;index<children.length;index++) {
      const child=children[index];
      if(getTagName(child)==='w:bookmarkStart') {
        if(properties.has('metadata/GoBack')) refuse('bookmark');
        cursorPair(child,children[++index]);
        properties.add('metadata/GoBack');
        allowed.add('unhandled-word-element:w:bookmarkStart');
        allowed.add('unhandled-word-element:w:bookmarkEnd');
        continue;
      }
      const name = getTagName(child);
      if (name === 'w:pPr') { inspectProperties(child, 'paragraph'); continue; }
      if (name === 'w:proofErr') {
        leaf(child);
        allowed.add('unhandled-word-element:w:proofErr');
        properties.add('metadata/proofErr');
        continue;
      }
      if (name !== 'w:r') refuse(name==='w:bookmarkStart'||name==='w:bookmarkEnd'?'bookmark':'word_structure');
      const parts=elements(child);
      if(parts.filter(p=>getTagName(p)==='w:rPr').length>1) refuse();
      for (const part of parts) {
        const tag = getTagName(part) ?? '';
        if (tag === 'w:rPr') { inspectProperties(part, 'run'); continue; }
        if (tag === 'w:t') {
          for (const t of getChildren(part)) {
            if (!('#text' in t)) refuse();
            text += String(t['#text']);
          }
          continue;
        }
        leaf(part);
        if (tag === 'w:tab') text += '\t';
        else if (tag === 'w:cr') text += '\n';
        else if (tag === 'w:br' && !part[':@']) text += '\n';
        else if (meta.has(tag)) {
          properties.add('metadata/' + tag.slice(2));
          allowed.add(tag === 'w:lastRenderedPageBreak' ? 'rendered-page-break-hint' : 'unhandled-word-element:w:proofErr');
        } else refuse();
      }
    }
    paragraphs.push(text);
  }
  return { paragraphs, properties: [...properties].sort(), allowed };
}

export async function reviewWordTransfer(
  article: StructuredArticle, bytes: Buffer, compilation: DocxFidelityCompilationResult,
  lossReportDigest: string, spacerStyleId: string | null, previewOnly = false,
): Promise<WordTransfer> {
  const { ir, lossReport } = compilation;
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  if (article.sourceSha256 !== sourceSha256 || ir.fingerprints.sourceBytesSha256 !== sourceSha256 ||
      lossReport.sourceSha256 !== sourceSha256 || lossReport.overallDisposition === 'unsupported' ||
      ir.accounting.unsupportedBlocks || ir.notes.references.length || ir.notes.definitions.length ||
      ir.mediaLibrary.assets.length || !article.segments.length ||
      article.segments.some(s => !s.text.length || s.preservationStatus === 'unsupported')) refuse();
  const { paragraphs, properties, allowed } = await inspectTransferXml(bytes);
  if (ir.blocks.length !== paragraphs.length) refuse('paragraph_identity');
  const blankPositions: number[] = [];
  let visible = 0;
  for (const [i, block] of ir.blocks.entries()) {
    if (block.kind !== 'paragraph' || block.text !== paragraphs[i] || block.fieldReferences.length ||
        block.hyperlinks.length || block.noteReferences.length || block.media.length || block.revisions.length ||
        block.runs.some(r => r.revision != null) || block.classification === 'unsupported') refuse();
    if (!block.text.length) {
      if (block.runs.length || (!spacerStyleId && !previewOnly)) refuse();
      blankPositions.push(i + 1);
    } else {
      const segment = article.segments[visible++];
      if (!segment || segment.text !== block.text || block.runs.map(run => run.text).join('') !== block.text) refuse('paragraph_identity');
    }
  }
  if (visible !== article.segments.length) refuse();
  for (const finding of lossReport.findings) {
    if (finding.disposition === 'supported') continue;
    if (finding.disposition !== 'review-required') refuse();
    if (!allowed.has(finding.construct) && !finding.construct.startsWith('character-style:') &&
        !finding.construct.startsWith('character-style-not-representable-in-native-placement:')) refuse('loss_accounting');
  }
  const review = { sourceSha256, lossReportDigest, properties, blankPositions, spacerStyleId };
  return { ...review, reviewDigest: createHash('sha256').update(JSON.stringify(review)).digest('hex') };
}
