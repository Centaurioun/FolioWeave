import {confirmFrozenField, frozenMetadata} from './frozen-word-fields.ts';
import type { ContentLedgerFieldReference, ContentLedgerRun } from '../../../packages/docx-core/src/content-ledger.ts';
import type { NativeWordEmphasis } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { IssueError } from './issue-error.ts';

export function reviewRequired(): never {
  throw new IssueError('NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW');
}

function validateDestination(value: string) {
  if (value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) reviewRequired();
  const url = URL.parse(value);
  if (!url || url.username || url.password) reviewRequired();
}

const templateHints = new Set(['fontHint', 'fontSizeHalfPoints', 'color']);
function inlineProperties(run: ContentLedgerRun) {
  const {characterStyle} = run.formatting;
  const hyperlink = run.hyperlinkTarget;
  if (run.revision) reviewRequired();
  if (hyperlink !== null) validateDestination(hyperlink);
  if (characterStyle === 'Hyperlink' && !hyperlink) reviewRequired();
  const bold = run.formatting.bold || characterStyle === 'Strong';
  const italic = run.formatting.italic || characterStyle === 'Emphasis';
  const underline = run.formatting.underline || characterStyle === 'Hyperlink';
  const style = characterStyle && !['Strong','Emphasis','Hyperlink'].includes(characterStyle) ? characterStyle : null;
  return {bold,italic,underline,style,hyperlink};
}

function projectRange(run: ContentLedgerRun, base: number, templateTypography: boolean) {
  const properties = inlineProperties(run);
  for (const hint of Object.keys(run.formattingHints ?? {})) {
    if (hint !== 'vertAlign' && !(templateTypography && templateHints.has(hint))) reviewRequired();
  }
  const vertical = run.formattingHints?.vertAlign;
  const position = vertical === 'baseline' ? undefined : vertical;
  const attributes = Object.entries({...properties,position}).filter(([,value]) => Boolean(value));
  if (!attributes.length) return null;
  return {
    startUtf16: base + run.startUtf16,
    endUtf16: base + run.endUtf16,
    ...Object.fromEntries(attributes),
  };
}

// Only static web links are safe to materialize. Never execute
// instructions or substitute the cached result for a dynamic Word field.
function staticLinks(fields: readonly ContentLedgerFieldReference[]) {
  const links = new Map<string, {target:string; text:string}>();
  for (const field of fields) {
    const url = /^\s*HYPERLINK\s+"([^"]+)"\s*$/i.exec(field.instruction)?.[1];
    const paragraph = /\/p\[(\d+)\]\/fldSimple\[\d+\]$/.exec(field.sourcePath)?.[1];
    if (!url || !paragraph || field.revision || !field.cachedResult) reviewRequired();
    const key = (field.sourcePath.startsWith('word/document.xml/') ? '0' : paragraph) + ':' + field.startUtf16;
    if (links.has(key) || field.endUtf16 !== field.startUtf16 + field.cachedResult.length) reviewRequired();
    links.set(key,{target:url,text:field.cachedResult});
  }
  return links;
}

function bindField(links:ReturnType<typeof staticLinks>, ordinal:number, run:ContentLedgerRun) {
  const key = ordinal + ":" + run.startUtf16;
  const link = links.get(key);
  if (!link) return run;
  if (run.hyperlinkTarget || !link.text.startsWith(run.text)) reviewRequired();
  links.delete(key);
  const remainder = link.text.slice(run.text.length);
  if (remainder) {
    const next = ordinal + ':' + run.endUtf16;
    if (links.has(next)) reviewRequired();
    links.set(next,{target:link.target,text:remainder});
  }
  return {...run,hyperlinkTarget:link.target};
}

// Word restarts run offsets after each paragraph. InDesign counts each
// paragraph boundary once, independently of UTF-16 surrogate pairs.
export function projectWordRuns(
  paragraphs: readonly string[],
  runs: readonly ContentLedgerRun[],
  templateTypography: boolean,
  fields: readonly ContentLedgerFieldReference[] = [],
) {
  const links = staticLinks(fields.filter(field=>{
    if (!frozenMetadata(field.instruction)) return true;
    if (!confirmFrozenField(field,paragraphs)) reviewRequired();
    return false;
  }));
  const emphasis: NativeWordEmphasis[] = [];
  let index = 0;
  let base = 0;
  for (const [ordinal,text] of paragraphs.entries()) {
    let cursor = 0;
    while (cursor < text.length) {
      const run = runs[index++];
      if (!run || !run.text || run.startUtf16 !== cursor || run.endUtf16 !== cursor + run.text.length ||
          !text.startsWith(run.text, cursor)) reviewRequired();
      const bound = bindField(links, ordinal, run);
      const span = projectRange(bound, base, templateTypography);
      if (span) emphasis.push(span);
      cursor = run.endUtf16;
    }
    base += text.length + 1;
  }
  if (links.size || index !== runs.length) reviewRequired();
  return emphasis;
}

export function nativeParagraphText(paragraphs: readonly string[]) {
  return paragraphs.map(text => text.replaceAll('\n', '\u2028')).join('\n');
}
