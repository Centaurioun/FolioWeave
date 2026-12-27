import type { ComposeIdmlParagraph } from './index.ts';

export function normalizeParagraphs(
  paragraphs: Array<string | ComposeIdmlParagraph>,
  paragraphStyleId?: string,
  characterStyleId?: string
): ComposeIdmlParagraph[] {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
    throw new Error('Paragraphs must be a non-empty ordered array.');
  }
  const normalized = paragraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!paragraphStyleId) {
        throw new Error('paragraphStyleId is required when paragraphs are strings.');
      }
      return { text: item, paragraphStyleId, characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) {
      throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    }
    const characterRuns = item.characterRuns?.map((run) => ({
      text: run.text,
      ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
    }));
    if (characterRuns && (
      characterRuns.length === 0 || characterRuns.some((run) =>
        typeof run.text !== 'string' ||
        (run.characterStyleId !== undefined && (typeof run.characterStyleId !== 'string' || run.characterStyleId.trim().length === 0))
      ) ||
      characterRuns.map((run) => run.text).join('') !== item.text
    )) {
      throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
    }
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
    };
  });
  if (normalized.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return normalized;
}
