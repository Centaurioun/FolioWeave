import type {ContentLedgerFieldReference} from '../../../packages/docx-core/src/content-ledger.ts';

// A locked metadata field is an author-frozen value. Never interpret switches,
// evaluate a command, fetch a resource or preserve page-dependent results.
const metadata = /^(?:DATE|TIME|CREATEDATE|SAVEDATE|AUTHOR|TITLE|SUBJECT|KEYWORDS|DOCPROPERTY)(?:\s|$)/i;
export function frozenMetadata(instruction:string) {
  return metadata.test(instruction.trim());
}

export function confirmFrozenField(field:ContentLedgerFieldReference, paragraphs:readonly string[]) {
  const match = /\/p\[(\d+)\]\/fldSimple\[\d+\]$/.exec(field.sourcePath);
  if (!match || field.revision || !field.cachedResult.trim()) return false;
  const ordinal = field.sourcePath.startsWith('word/document.xml/') ? 0 : Number(match[1]);
  return paragraphs[ordinal]?.slice(field.startUtf16,field.endUtf16)===field.cachedResult;
}
