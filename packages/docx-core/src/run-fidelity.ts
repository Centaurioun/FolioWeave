import type { ContentLedgerBlock, ContentLedgerRun } from './content-ledger.ts';

export interface PreparedCharacterRun extends ContentLedgerRun {}

export interface CharacterRunMapping {
  format: 'folioweave-docx-character-run-map';
  version: 1;
  blockId: string;
  text: string;
  offsetUnit: 'utf16-code-units-and-unicode-code-points';
  runs: PreparedCharacterRun[];
  nativeRoundTrip: 'not-verified';
}

/**
 * Validate and copy the ledger's run ranges into a downstream-ready map.
 * This proves internal source-to-ledger coverage only; it does not assign
 * native character indexes or claim a renderer round-trip.
 */
export function prepareCharacterRunMapping(
  block: Pick<ContentLedgerBlock, 'id' | 'text' | 'runs'>,
): CharacterRunMapping {
  let utf16Cursor = 0;
  let codePointCursor = 0;
  let reconstructed = '';
  const runs = block.runs.map((run, index): PreparedCharacterRun => {
    const runCodePointLength = Array.from(run.text).length;
    const expectedEndUtf16 = utf16Cursor + run.text.length;
    const expectedEndCodePoint = codePointCursor + runCodePointLength;

    if (run.sourceOrder !== index) {
      throw new Error(`Character runs are out of source order at index ${index}`);
    }
    if (run.startUtf16 !== utf16Cursor || run.endUtf16 !== expectedEndUtf16) {
      throw new Error(`Character run UTF-16 offsets are not contiguous at index ${index}`);
    }
    if (run.startCodePoint !== codePointCursor || run.endCodePoint !== expectedEndCodePoint) {
      throw new Error(`Character run code-point offsets do not match text at index ${index}`);
    }
    if (block.text.slice(run.startUtf16, run.endUtf16) !== run.text) {
      throw new Error(`Character run text does not match paragraph source at index ${index}`);
    }

    utf16Cursor = expectedEndUtf16;
    codePointCursor = expectedEndCodePoint;
    reconstructed += run.text;
    return {
      ...run,
      formatting: { ...run.formatting },
    };
  });

  if (reconstructed !== block.text || utf16Cursor !== block.text.length || codePointCursor !== Array.from(block.text).length) {
    throw new Error('Character runs do not cover the complete paragraph text');
  }

  return {
    format: 'folioweave-docx-character-run-map',
    version: 1,
    blockId: block.id,
    text: block.text,
    offsetUnit: 'utf16-code-units-and-unicode-code-points',
    runs,
    nativeRoundTrip: 'not-verified',
  };
}
