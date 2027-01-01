import type { ContentLedgerRun } from '../../../packages/docx-core/src/content-ledger.ts';
import type { NativeWordEmphasis } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { IssueError } from './issue.ts';

export function reviewRequired(): never {
  throw new IssueError('NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW');
}

const templateHints = new Set(['fontHint', 'fontSizeHalfPoints', 'color']);
function projectRange(run: ContentLedgerRun, base: number, templateTypography: boolean) {
  const { bold, italic, underline, characterStyle } = run.formatting;
  if (characterStyle || run.hyperlinkTarget || run.revision) reviewRequired();
  for (const hint of Object.keys(run.formattingHints ?? {})) {
    if (hint !== 'vertAlign' && !(templateTypography && templateHints.has(hint))) reviewRequired();
  }
  const vertical = run.formattingHints?.vertAlign;
  const position = vertical === 'baseline' ? undefined : vertical;
  if (!bold && !italic && !underline && !position) return null;
  return {
    startUtf16: base + run.startUtf16,
    endUtf16: base + run.endUtf16,
    ...(bold && { bold }), ...(italic && { italic }), ...(underline && { underline }),
    ...(position && { position }),
  };
}

// Word restarts run offsets after each paragraph. InDesign counts each
// paragraph boundary once, independently of UTF-16 surrogate pairs.
export function projectWordRuns(
  paragraphs: readonly string[],
  runs: readonly ContentLedgerRun[],
  templateTypography: boolean,
) {
  const emphasis: NativeWordEmphasis[] = [];
  let index = 0;
  let base = 0;
  for (const text of paragraphs) {
    let cursor = 0;
    while (cursor < text.length) {
      const run = runs[index++];
      if (!run || !run.text || run.startUtf16 !== cursor || run.endUtf16 !== cursor + run.text.length ||
          !text.startsWith(run.text, cursor)) reviewRequired();
      const span = projectRange(run, base, templateTypography);
      if (span) emphasis.push(span);
      cursor = run.endUtf16;
    }
    base += text.length + 1;
  }
  if (index !== runs.length) reviewRequired();
  return emphasis;
}

export function nativeParagraphText(paragraphs: readonly string[]) {
  return paragraphs.map(text => text.replaceAll('\n', '\u2028')).join('\n');
}
