import type { wordReviewMaterial } from '../word-review-material.ts';

// RTF control words are constant. Never interpolate raw Word strings, URLs or field instructions.
export function rtfText(text:string) {
  let result='';
  for (let i=0;i<text.length;i++) {
    const n=text.charCodeAt(i);
    if (n===9) result+='\\tab ';
    else if (n===13 || n===10 || n===8232) {
      result+='\\line ';
      if (n===13 && text.charCodeAt(i+1)===10) i++;
    } else if (n===92 || n===123 || n===125) result+='\\'+text[i];
    else if (n>=32 && n<127) result+=text[i];
    else result+='\\u'+(n>32767?n-65536:n)+'?';
  }
  return result;
}
export const rtfHeader='{\\rtf1\\ansi\\uc1\\deff0{\\fonttbl{\\f0\\fnil Arial;}}\\f0\\fs22 ';
type NoteSource=Awaited<ReturnType<typeof wordReviewMaterial>>['noteSources'][number];
type NoteRun=NoteSource['runs'][number];

const MAX_NOTE_PARAGRAPHS=1024;
const MAX_NOTE_RUNS=16384;
const MAX_NOTE_TEXT_CHARS=512*1024;
const MAX_EDITABLE_BYTES=16*1024*1024;

function parseNoteRunProvenance(source:NoteSource, run:NoteRun) {
  const prefix=source.kind+'-'+source.id+'-p-';
  if (!run.id.startsWith(prefix)) return null;
  const match=/^(0|[1-9]\d*):run-(0|[1-9]\d*):([0-9a-f]{12})$/.exec(run.id.slice(prefix.length));
  if (!match) return null;
  const paragraphIndex=Number(match[1]);
  const runIndex=Number(match[2]);
  if (!Number.isSafeInteger(paragraphIndex) || !Number.isSafeInteger(runIndex) || runIndex!==run.sourceOrder) return null;
  return {paragraphIndex, runIndex};
}

function validateParagraphRuns(runs:readonly NoteRun[]) {
  let utf16=0;
  let codePoint=0;
  let combined='';
  for (let i=0;i<runs.length;i++) {
    const run=runs[i];
    if (run.sourceOrder!==i || run.text.length===0 ||
        !Number.isInteger(run.startUtf16) || !Number.isInteger(run.endUtf16) ||
        !Number.isInteger(run.startCodePoint) || !Number.isInteger(run.endCodePoint) ||
        run.startUtf16!==utf16 || run.endUtf16!==utf16+run.text.length) return false;
    const cpLen=Array.from(run.text).length;
    if (run.startCodePoint!==codePoint || run.endCodePoint!==codePoint+cpLen) return false;
    utf16=run.endUtf16;
    codePoint=run.endCodePoint;
    combined+=run.text;
  }
  return Array.from(combined).length===codePoint;
}

// Review drafts only. Never convert an unsupported production note to an approved one.
export function reviewedNoteRuns(source:NoteSource, text:string) {
  if (!source || (source.kind!=='footnote' && source.kind!=='endnote') || !source.id ||
      !text || text.length>MAX_NOTE_TEXT_CHARS || source.text!==text ||
      source.referencedBy.length!==1 || source.hyperlinks.length ||
      source.fieldReferences?.length || source.noteReferences.length || source.media.length ||
      source.revisions.length || !Array.isArray(source.runs) ||
      source.runs.length===0 || source.runs.length>MAX_NOTE_RUNS ||
      source.runs.some(r=>r.revision || r.hyperlinkTarget)) return null;
  const marker='unhandled-word-element:w:'+source.kind+'Ref';
  if (!source.unsupportedConstructs.includes(marker) || source.unsupportedConstructs.some(c=>
      c!==marker && c!=='unhandled-word-element:w:proofErr' &&
      !/^paragraph-property:w:(rPr|jc|spacing|ind|autoSpaceDE|autoSpaceDN|adjustRightInd)$/.test(c) &&
      !/^run-property:w:(rFonts|sz|szCs|lang|kern|iCs|bCs|color)$/.test(c))) return null;

  let maxNewlines=0;
  for (let i=0;i<text.length;i++) if (text.charCodeAt(i)===10) maxNewlines++;

  const hasNotePrefix=source.runs.some(r=>/^(?:footnote|endnote)-/.test(r.id));
  let paragraphs:NoteRun[][];
  if (hasNotePrefix) {
    paragraphs=[];
    let lastParagraphIndex=-1;
    for (const run of source.runs) {
      const parsed=parseNoteRunProvenance(source, run);
      if (!parsed || parsed.paragraphIndex<lastParagraphIndex ||
          parsed.paragraphIndex>maxNewlines || parsed.paragraphIndex>=MAX_NOTE_PARAGRAPHS) return null;
      while (paragraphs.length<=parsed.paragraphIndex) paragraphs.push([]);
      paragraphs[parsed.paragraphIndex].push(run);
      lastParagraphIndex=parsed.paragraphIndex;
    }
    for (const pRuns of paragraphs) if (!validateParagraphRuns(pRuns)) return null;
    const joined=paragraphs.map(pRuns=>pRuns.map(r=>r.text).join('')).join('\n');
    if (joined!==text) {
      if (!text.startsWith(joined)) return null;
      const tail=text.slice(joined.length);
      if (!tail.length || !/^\n+$/.test(tail) || paragraphs.length+tail.length>MAX_NOTE_PARAGRAPHS) return null;
      for (let i=0;i<tail.length;i++) paragraphs.push([]);
    }
  } else {
    if (!validateParagraphRuns(source.runs) || source.runs.map(r=>r.text).join('')!==text) return null;
    paragraphs=[source.runs];
  }

  return paragraphs.map(pRuns=>pRuns.map(r=>{
    const f=r.formatting;
    return '{'+(f.bold?'\\b ':'')+(f.italic?'\\i ':'')+(f.underline?'\\ul ':'')+rtfText(r.text)+'}';
  }).join('')).join('\\par ');
}

export function editableWord(material:Awaited<ReturnType<typeof wordReviewMaterial>>) {
  const {ir}=material;
  const fragments=[rtfHeader];
  const issues:{position:number;reason:string}[]=[];
  let bytes=rtfHeader.length+1;
  function append(fragment:string) {
    bytes+=fragment.length;
    if (bytes>MAX_EDITABLE_BYTES) throw new Error('EDITABLE_TEXT_LIMIT');
    fragments.push(fragment);
  }
  const notes=new Map(ir.notes.definitions.map(note=>[note.kind+'/'+note.id,note]));
  if (notes.size!==ir.notes.definitions.length) return {reason:'duplicate-note',position:null};
  const used=new Set<string>();
  const checkedNotes=new Set<string>();
  const renderedRefs=new Map<string,{blockId:string;blockOrder:number;anchorUtf16:number;anchorCodePoint:number}>();
  const sources=new Map(material.noteSources?.map(n=>[n.kind+'/'+n.id,n]));
  if (sources.size!==(material.noteSources?.length??0)) return {reason:'duplicate-note',position:null};
  if (sources.size!==ir.notes.definitions.length) return {reason:'review-notes',position:null};
  for (const [i,block] of ir.blocks.entries()) {
    const position=i+1;
    function review(reason:string) {issues.push({position,reason});}
    if (block.unsupportedConstructs.length) review('review-source-constructs');
    if (block.kind==='table') {
      const rows=block.table.rows;
      const width=rows[0]?.cells.length;
      if (block.table.cellSourceMap?.some(cell=>cell.mappingStatus!=='mapped' || cell.noteReferences.length))
        return {reason:'complex-table',position};
      if (!width || width>32 || rows.some(r=>r.cells.length!==width || r.cells.some((c,index)=>
          c.gridStart!==index || c.gridSpan!==1 || c.horizontalMerge!=='none' || c.verticalMerge!=='none' ||
          c.nestedTables.length))) return {reason:'complex-table',position};
      review('editable-cell-text-only');
      for (const row of rows) {
        append('\\trowd\\trgaph60 ');
        for (let col=1;col<=width;col++) append('\\cellx'+Math.floor(8400*col/width)+' ');
        for (const cell of row.cells) append('\\pard\\intbl '+(cell.paragraphs?.length && cell.paragraphs.map(p=>p.text).join('\n')===cell.text
          ?cell.paragraphs.map(p=>rtfText(p.text)).join('\\par '):rtfText(cell.text))+'\\cell ');
        append('\\row ');
      }
      append('\\pard ');
      continue;
    }
    if (block.kind!=='paragraph' || block.revisions.length || block.runs.some(r=>r.revision) ||
        block.runs.map(r=>r.text).join('')!==block.text) return {reason:'manual-word-review',position};
    if (block.hyperlinks.length || block.fieldReferences.length) review('display-text-only-inert-links-and-fields');
    if (block.media.length) review('place-media-separately');
    const anchors=new Map<number,string[]>();
    let pendingNoteBytes=0;
    for (const ref of block.noteReferences) {
      if (ref.kind!=='footnote' && ref.kind!=='endnote') return {reason:'ambiguous-note-anchor',position};
      const key=ref.kind+'/'+ref.noteId;
      const note=notes.get(key);
      if (!ref.noteId || !note || note.resolution!=='linked' ||
          note.referencedByBlockIds.length!==1 || note.referencedByBlockIds[0]!==block.id ||
          used.has(key) || ref.tableCoordinates!=null ||
          !Number.isInteger(ref.anchorUtf16) || ref.anchorUtf16<0 || ref.anchorUtf16>block.text.length ||
          ref.anchorCodePoint===null || !Number.isInteger(ref.anchorCodePoint) || ref.anchorCodePoint<0 ||
          Array.from(block.text.slice(0,ref.anchorUtf16)).length!==ref.anchorCodePoint ||
          /[\uDC00-\uDFFF]/.test(block.text.charAt(ref.anchorUtf16))) return {reason:'ambiguous-note-anchor',position};
      used.add(key);
      const source=sources.get(key);
      if (!source || source.referencedBy.length!==1 || source.referencedBy[0]!==block.id) return {reason:'review-notes',position};
      const content=reviewedNoteRuns(source,note.text);
      if (content===null) return {reason:'review-notes',position};
      checkedNotes.add(key);
      renderedRefs.set(key,{blockId:block.id,blockOrder:block.sourceOrder,anchorUtf16:ref.anchorUtf16,anchorCodePoint:ref.anchorCodePoint});
      const marker='{\\super\\chftn}{\\footnote'+(ref.kind==='endnote'?'\\ftnalt':'')+
        ' {\\super\\chftn}'+content+'}';
      pendingNoteBytes+=marker.length;
      if (bytes+pendingNoteBytes>MAX_EDITABLE_BYTES) throw new Error('EDITABLE_TEXT_LIMIT');
      anchors.set(ref.anchorUtf16,[...(anchors.get(ref.anchorUtf16)??[]),marker]);
      review('check-note-numbering-and-format');
    }
    append('\\pard ');
    let at=0;
    let cp=0;
    for (let runIndex=0;runIndex<block.runs.length;runIndex++) {
      const run=block.runs[runIndex];
      const f=run.formatting;
      append('{'+(f.bold?'\\b ':'')+(f.italic?'\\i ':'')+(f.underline?'\\ul ':''));
      const runCpLen=Array.from(run.text).length;
      if (run.sourceOrder!==runIndex || run.startUtf16!==at || run.endUtf16!==at+run.text.length ||
          run.startCodePoint!==cp || run.endCodePoint!==cp+runCpLen) return {reason:'run-offset',position};
      cp+=runCpLen;
      let start=at;
      for (;at<run.endUtf16;at++) if (anchors.has(at)) {
        append(rtfText(block.text.slice(start,at))+anchors.get(at)!.join(''));
        start=at;
      }
      append(rtfText(block.text.slice(start,at))+'}');
    }
    if (at!==block.text.length || cp!==block.codePointCount || cp!==Array.from(block.text).length) return {reason:'run-offset',position};
    append((anchors.get(at)??[]).join('')+'\\par ');
  }
  const seenIrRefs=new Set<string>();
  const irRefsValid=ir.notes.references.length===used.size && ir.notes.references.every(ref=>{
    const key=ref.kind+'/'+ref.noteId;
    if (seenIrRefs.has(key)) return false;
    seenIrRefs.add(key);
    const rendered=renderedRefs.get(key);
    const note=notes.get(key);
    return Boolean(rendered && note) && ref.resolution==='resolved' && ref.noteText===note!.text &&
      ref.source.anchorValid && ref.source.tableCoordinates===null &&
      ref.source.blockId===rendered!.blockId && ref.source.blockOrder===rendered!.blockOrder &&
      ref.source.anchorUtf16===rendered!.anchorUtf16 && ref.source.anchorCodePoint===rendered!.anchorCodePoint;
  });
  if (ir.notes.unlinkedNotes.length>0 || !irRefsValid || seenIrRefs.size!==used.size ||
      ir.notes.issues.some(issue=>issue.code!=='unsupported-note-content' ||
        !checkedNotes.has(issue.kind+'/'+issue.noteId)) ||
      used.size!==ir.notes.definitions.length) return {reason:'review-notes',position:null};
  return {rtf:fragments.join('')+'}',issues};
}
