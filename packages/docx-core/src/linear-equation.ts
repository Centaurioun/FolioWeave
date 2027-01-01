import {getChildren, getTagName, extractDirectText, type OrderedXmlNode} from './ooxml-traversal.ts';

// Only literal linear OMML has a lossless text projection. Never concatenate
// the children of fractions, matrices, scripts or other structured operators.
export function linearEquation(node: OrderedXmlNode): string | null {
  if (getTagName(node) !== 'm:oMath') return null;
  const parts: string[] = [];
  const runs = getChildren(node);
  if (runs.some(run => getTagName(run) !== 'm:r' || run[':@'])) return null;
  for (const part of runs.flatMap(getChildren)) {
    if (getTagName(part) !== 'm:t') return null;
    const children = getChildren(part);
    if (children.some(child => !Object.hasOwn(child, '#text'))) return null;
    parts.push(extractDirectText(children));
  }
  const value = parts.join('');
  return value.trim() ? value : null;
}
