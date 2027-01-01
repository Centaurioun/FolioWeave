import {getChildren, getTagName, type OrderedXmlNode} from './ooxml-traversal.ts';
import {linearEquation} from './linear-equation.ts';

type Script = {startUtf16:number; endUtf16:number; position:'superscript'|'subscript'};

function literal(group:OrderedXmlNode) {
  return linearEquation({'m:oMath':getChildren(group)});
}

// Preserve the exact sequence of authored symbols. Vertical positions carry
// the script semantics. Ambiguous stacked or nested scripts need a renderer.
export function scriptEquation(node:OrderedXmlNode, offset:number) {
  const spans:Script[]=[];
  let text='';
  for (const part of getChildren(node)) {
    const tag=getTagName(part);
    if (tag==='m:r') {
      const plain=linearEquation({'m:oMath':[part]});
      if (!plain) return null;
      text+=plain;
      continue;
    }
    if (tag!=='m:sSup' && tag!=='m:sSub') return null;
    const children=getChildren(part);
    const sup=tag==='m:sSup';
    if (children.length!==2 || getTagName(children[0])!=='m:e' ||
        getTagName(children[1])!==(sup?'m:sup':'m:sub')) return null;
    const base=literal(children[0]), script=literal(children[1]);
    if (!base || !script) return null;
    text+=base;
    const startUtf16=offset+text.length;
    text+=script;
    spans.push({startUtf16,endUtf16:offset+text.length,position:sup?'superscript':'subscript'});
  }
  return text ? {text,spans} : null;
}
