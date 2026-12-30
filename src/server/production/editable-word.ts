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

// Review drafts only. Never convert an unsupported production note to an approved one.
export function reviewedNoteRuns(source:NoteSource, text:string) {
  if(!text || source.text!==text || source.referencedBy.length!==1 || source.hyperlinks.length ||
     source.fieldReferences?.length || source.noteReferences.length || source.media.length ||
     source.revisions.length || source.runs.some(r=>r.revision || r.hyperlinkTarget) ||
     source.runs.map(r=>r.text).join('')!==text) return null;
  const marker='unhandled-word-element:w:'+source.kind+'Ref';
  if(!source.unsupportedConstructs.includes(marker) || source.unsupportedConstructs.some(c=>
    c!==marker && c!=='unhandled-word-element:w:proofErr' &&
    !/^paragraph-property:w:(rPr|jc|spacing|ind|autoSpaceDE|autoSpaceDN|adjustRightInd)$/.test(c) &&
    !/^run-property:w:(rFonts|sz|szCs|lang|kern|iCs|bCs|color)$/.test(c))) return null;
  return source.runs.map(r=>{
    const f=r.formatting;
    return '{'+(f.bold?'\\b ':'')+(f.italic?'\\i ':'')+(f.underline?'\\ul ':'')+rtfText(r.text)+'}';
  }).join('');
}

export function editableWord(material:Awaited<ReturnType<typeof wordReviewMaterial>>) {
  const {ir}=material;
  const fragments=[rtfHeader];
  const issues:{position:number;reason:string}[]=[];
  let bytes=0;
  function append(fragment:string) {
    bytes+=fragment.length;
    if (bytes>16*1024*1024) throw new Error('EDITABLE_TEXT_LIMIT');
    fragments.push(fragment);
  }
  const notes=new Map(ir.notes.definitions.map(note=>[note.kind+'/'+note.id,note]));
  const used=new Set<string>();
  const checkedNotes=new Set<string>();
  const sources=new Map(material.noteSources?.map(n=>[n.kind+'/'+n.id,n]));
  if(sources.size!==(material.noteSources?.length??0)) return {reason:'duplicate-note',position:null};
  for (const [i,block] of ir.blocks.entries()) {
    const position=i+1;
    function review(reason:string) {issues.push({position,reason});}
    if (block.unsupportedConstructs.length) review('review-source-constructs');
    if (block.kind==='table') {
      const rows=block.table.rows;
      const width=rows[0]?.cells.length;
      if (!width || width>32 || rows.some(r=>r.cells.length!==width || r.cells.some((c,index)=>
          c.gridStart!==index || c.gridSpan!==1 || c.horizontalMerge!=='none' || c.verticalMerge!=='none' ||
          c.nestedTables.length))) return {reason:'complex-table',position};
      review('editable-cell-text-only');
      for (const row of rows) {
        append('\\trowd\\trgaph60 ');
        for (let col=1;col<=width;col++) append('\\cellx'+Math.floor(8400*col/width)+' ');
        for (const cell of row.cells) append('\\pard\\intbl '+rtfText(cell.text)+'\\cell ');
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
    for (const ref of block.noteReferences) {
      const key=ref.kind+'/'+ref.noteId;
      const note=notes.get(key);
      if (!note || note.resolution!=='linked' || used.has(key) || ref.anchorUtf16>block.text.length ||
          ref.anchorCodePoint===null || Array.from(block.text.slice(0,ref.anchorUtf16)).length!==ref.anchorCodePoint ||
          /[\uDC00-\uDFFF]/.test(block.text.charAt(ref.anchorUtf16))) return {reason:'ambiguous-note-anchor',position};
      used.add(key);
      const source=sources.get(key);
      const content=source && reviewedNoteRuns(source,note.text);
      if(content) checkedNotes.add(key);
      const marker='{\\super\\chftn}{\\footnote'+(ref.kind==='endnote'?'\\ftnalt':'')+
        ' {\\super\\chftn}'+(content||rtfText(note.text))+'}';
      anchors.set(ref.anchorUtf16,[...(anchors.get(ref.anchorUtf16)??[]),marker]);
      review('check-note-numbering-and-format');
    }
    append('\\pard ');
    let at=0;
    for (const run of block.runs) {
      const f=run.formatting;
      append('{'+(f.bold?'\\b ':'')+(f.italic?'\\i ':'')+(f.underline?'\\ul ':''));
      if (run.startUtf16!==at || run.endUtf16!==at+run.text.length) return {reason:'run-offset',position};
      let start=at;
      for (;at<run.endUtf16;at++) if (anchors.has(at)) {
        append(rtfText(block.text.slice(start,at))+anchors.get(at)!.join(''));
        start=at;
      }
      append(rtfText(block.text.slice(start,at))+'}');
    }
    append((anchors.get(at)??[]).join('')+'\\par ');
  }
  if (ir.notes.issues.some(issue=>issue.code!=='unsupported-note-content' ||
    !checkedNotes.has(issue.kind+'/'+issue.noteId)) || used.size!==ir.notes.definitions.length) return {reason:'review-notes',position:null};
  return {rtf:fragments.join('')+'}',issues};
}
