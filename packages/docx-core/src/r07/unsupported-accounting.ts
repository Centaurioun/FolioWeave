import type {
  ContentSegment,
  DocxTrackedRevision,
  EditorialContentRole,
  StructuredArticle,
} from '../../../contracts/src/index.ts';
import {
  IMAGE_RELATIONSHIP_TYPE,
  isUnsupportedConstructFlag,
  type RelationshipEntry,
  type RelationshipMap,
} from '../ooxml-traversal.ts';
import {
  formatDocxSourceBlockId,
  inferDocxParagraphRoleAndHeading,
} from '../paragraph-projection.ts';
import type {
  ExtractedNoteData,
  ParagraphExtraction,
  TableExtractionSummary,
} from './inline-capture.ts';

export interface DocxAccountingState {
  relEntries: RelationshipMap;
  footnoteDataById: Map<string, ExtractedNoteData>;
  endnoteDataById: Map<string, ExtractedNoteData>;
  segments: ContentSegment[];
  images: StructuredArticle['images'];
  warnings: string[];
  blockCounter: number;
  nonEmptyParagraphIndex: number;
  tablesDetected: number;
  footnotesDetected: number;
  endnotesDetected: number;
  unlinkedFootnotesCount: number;
  unlinkedEndnotesCount: number;
  trackedInsertionsCount: number;
  trackedDeletionsCount: number;
  consumedFootnoteIds: Set<string>;
  consumedEndnoteIds: Set<string>;
  pendingEndnoteRefs: Array<{ parentBlockId: string; endnoteId: string }>;
  recordedImageTargets: Set<string>;
}

interface NoteSegmentInput {
  blockId: string;
  kind: 'footnote' | 'endnote';
  noteId: string;
  styleName: string;
  noteData: ExtractedNoteData;
  unsupportedFormattingFlags: string[];
  parentBlockId: string | null;
  notes: string[];
}

export function createDocxAccountingState(
  relEntries: RelationshipMap,
  footnoteDataById: Map<string, ExtractedNoteData>,
  endnoteDataById: Map<string, ExtractedNoteData>
): DocxAccountingState {
  return {
    relEntries,
    footnoteDataById,
    endnoteDataById,
    segments: [],
    images: [],
    warnings: [],
    blockCounter: 0,
    nonEmptyParagraphIndex: 0,
    tablesDetected: 0,
    footnotesDetected: 0,
    endnotesDetected: 0,
    unlinkedFootnotesCount: 0,
    unlinkedEndnotesCount: 0,
    trackedInsertionsCount: 0,
    trackedDeletionsCount: 0,
    consumedFootnoteIds: new Set<string>(),
    consumedEndnoteIds: new Set<string>(),
    pendingEndnoteRefs: [],
    recordedImageTargets: new Set<string>(),
  };
}

function countWords(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).filter(Boolean).length : 0;
}

function accumulateRevisionCounts(
  state: DocxAccountingState,
  revisions: DocxTrackedRevision[]
): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const rev of revisions) {
    if (rev.type === 'insertion') insertions++;
    else if (rev.type === 'deletion') deletions++;
  }
  state.trackedInsertionsCount += insertions;
  state.trackedDeletionsCount += deletions;
  return { insertions, deletions };
}

function appendNoteSegment(state: DocxAccountingState, input: NoteSegmentInput): void {
  state.segments.push({
    sourceBlockId: input.blockId,
    orderIndex: state.segments.length,
    role: input.kind,
    styleName: input.styleName,
    headingLevel: null,
    text: input.noteData.text,
    charCount: input.noteData.text.length,
    wordCount: countWords(input.noteData.text),
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      hasEndnoteRefs: false,
      isPartialRunFormatting: false,
    },
    paragraphFormatting: {
      alignment: null,
      hasParagraphDefaultBold: false,
      hasParagraphDefaultItalic: false,
    },
    unsupportedFormattingFlags: input.unsupportedFormattingFlags,
    revisions: input.noteData.revisions,
    referencedFootnoteIds: [],
    referencedEndnoteIds: [],
    footnoteId: input.kind === 'footnote' ? input.noteId : null,
    endnoteId: input.kind === 'endnote' ? input.noteId : null,
    noteKind: input.kind,
    parentBlockId: input.parentBlockId,
    tableMetadata: null,
    preservationStatus: input.noteData.hasUnsupportedConstruct ? 'unsupported' : 'review-required',
    notes: input.notes,
  });
}

function recordEmbeddedImage(
  state: DocxAccountingState,
  rId: string,
  rel: RelationshipEntry | undefined,
  captionCandidate: string | null,
  deduplicateExisting = false
): void {
  const targetPath = rel?.target ?? `word/media/${rId}`;
  if (deduplicateExisting && state.recordedImageTargets.has(targetPath)) return;
  state.recordedImageTargets.add(targetPath);
  if (rel?.ambiguous) {
    state.warnings.push(`Görsel ilişkisi belirsiz (yinelenen ilişki kimliği): ${rId} -> ${targetPath}`);
  }
  if (rel?.external) {
    state.warnings.push(`Harici görsel ilişkisi tespit edildi (TargetMode="External"): ${rId} -> ${targetPath}`);
  }
  if (rel && rel.type !== IMAGE_RELATIONSHIP_TYPE) {
    state.warnings.push(`Beklenmeyen görsel ilişki türü (${rel.type ?? 'null'}): ${rId} -> ${targetPath}`);
  }
  state.images.push({
    imageId: `img-${state.images.length + 1}`,
    targetPath,
    captionCandidate,
    status: 'embedded-reference',
    external: rel?.external ?? false,
    relationshipType: rel?.type ?? null,
    ambiguous: Boolean(rel?.ambiguous),
  });
}

function emitLinkedNotes(
  state: DocxAccountingState,
  parentBlockId: string,
  footnoteIds: string[],
  endnoteIds: string[]
): void {
  for (const fnId of footnoteIds) {
    if (state.consumedFootnoteIds.has(fnId)) continue;
    state.consumedFootnoteIds.add(fnId);
    const fnData = state.footnoteDataById.get(fnId);
    if (fnData) {
      state.footnotesDetected++;
      state.blockCounter++;
      const fnBlockId = `block-${state.blockCounter}`;
      accumulateRevisionCounts(state, fnData.revisions);
      for (const rId of fnData.embedRelIds) {
        const rel = fnData.rels.get(rId) ?? state.relEntries.get(rId);
        recordEmbeddedImage(state, rId, rel, fnData.text.trim() || null);
      }

      appendNoteSegment(state, {
        blockId: fnBlockId,
        kind: 'footnote',
        noteId: fnId,
        styleName: `Footnote #${fnId}`,
        noteData: fnData,
        unsupportedFormattingFlags: fnData.unsupportedFlags,
        parentBlockId,
        notes: [`Üst blok ${parentBlockId} içindeki #${fnId} numaralı dipnot metni.`],
      });
    } else {
      const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${fnId} numaralı dipnot "word/footnotes.xml" içinde bulunamadı.`;
      state.warnings.push(missingMsg);
    }
  }

  for (const enId of endnoteIds) {
    if (state.consumedEndnoteIds.has(enId)) continue;
    state.consumedEndnoteIds.add(enId);
    state.pendingEndnoteRefs.push({ parentBlockId, endnoteId: enId });
  }
}

function evaluateParagraphAccounting(
  state: DocxAccountingState,
  sourceBlockId: string,
  acc: ParagraphExtraction,
  rawText: string
): { preservationStatus: ContentSegment['preservationStatus']; notes: string[] } {
  const notes: string[] = [];
  let preservationStatus: ContentSegment['preservationStatus'] = 'preserved';

  const { insertions: insCount, deletions: delCount } = accumulateRevisionCounts(
    state,
    acc.revisions
  );

  if (acc.hasTrackedChanges || acc.revisions.length > 0) {
    preservationStatus = 'review-required';
    const msg = `${sourceBlockId}: İzlenen değişiklik (Track Changes: ${insCount} ekleme, ${delCount} silme) tespit edildi; silinen metinler ana metne karıştırılmadan ayrı revizyon kaydı olarak korundu.`;
    notes.push(msg);
    state.warnings.push(msg);
  }
  if (acc.hasMath) {
    preservationStatus = 'unsupported';
    const msg = `${sourceBlockId}: Word matematiksel denklem (oMath) öğesi tespit edildi; InDesign dizgisi için manuel kontrol gerekir.`;
    notes.push(msg);
    state.warnings.push(msg);
  }
  if (acc.hasDrawingOrImage) {
    preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
    const msg = `${sourceBlockId}: Paragraf içi gömülü görsel/çizim referansı tespit edildi.`;
    notes.push(msg);
    for (const rId of acc.embedRelIds) {
      const rel = state.relEntries.get(rId);
      recordEmbeddedImage(state, rId, rel, rawText.trim() || null);
    }
  }
  if (acc.hasFootnoteRefs) {
    preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
    notes.push(`${sourceBlockId}: Dipnot referansı (#${acc.footnoteIds.join(', #')}) içeriyor.`);
  }
  if (acc.hasEndnoteRefs) {
    preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
    notes.push(`${sourceBlockId}: Sonnot referansı (#${acc.endnoteIds.join(', #')}) içeriyor.`);
  }
  if (acc.unsupportedFlags.size > 0) {
    const flagArray = Array.from(acc.unsupportedFlags);
    const hasHardUnsupported =
      acc.hasUnsupportedConstruct || flagArray.some(isUnsupportedConstructFlag);
    if (hasHardUnsupported) {
      preservationStatus = 'unsupported';
    } else {
      preservationStatus = preservationStatus === 'preserved' ? 'review-required' : preservationStatus;
    }
    const flagList = flagArray.join(', ');
    const msg = `${sourceBlockId}: Ek biçimlendirme/alan bayrakları tespit edildi (${flagList}); inceleme önerilir.`;
    notes.push(msg);
    state.warnings.push(msg);
  } else if (acc.hasUnsupportedConstruct) {
    preservationStatus = 'unsupported';
  }

  return { preservationStatus, notes };
}

export function accountParagraphBlock(
  state: DocxAccountingState,
  acc: ParagraphExtraction,
  rawText: string
): void {
  const sourceBlockId = formatDocxSourceBlockId(state.blockCounter);
  state.blockCounter++;

  const { preservationStatus, notes } = evaluateParagraphAccounting(
    state,
    sourceBlockId,
    acc,
    rawText
  );

  const { role, headingLevel } = inferDocxParagraphRoleAndHeading(
    acc.styleVal,
    rawText,
    state.nonEmptyParagraphIndex
  );
  if (rawText.trim().length > 0) state.nonEmptyParagraphIndex++;

  const isPartialRunFormatting =
    acc.formattedTextRuns > 0 && acc.formattedTextRuns < acc.totalTextRuns;

  const displayOrRawText =
    rawText.length > 0
      ? rawText
      : acc.revisions.some((r) => r.type === 'deletion')
      ? ''
      : '[Gömülü Nesne / Görsel Bloğu]';

  state.segments.push({
    sourceBlockId,
    orderIndex: state.segments.length,
    role: acc.hasMath && rawText.length === 0 ? 'unsupported' : role,
    styleName: acc.styleVal,
    headingLevel,
    text: displayOrRawText,
    charCount: rawText.length,
    wordCount: countWords(rawText),
    inlineFormatting: {
      hasBold: acc.hasBold,
      hasItalic: acc.hasItalic,
      hasUnderline: acc.hasUnderline,
      hasLinks: acc.hasLinks,
      hasFootnoteRefs: acc.hasFootnoteRefs,
      hasEndnoteRefs: acc.hasEndnoteRefs,
      isPartialRunFormatting,
    },
    paragraphFormatting: {
      alignment: acc.alignment,
      hasParagraphDefaultBold: acc.hasParagraphDefaultBold,
      hasParagraphDefaultItalic: acc.hasParagraphDefaultItalic,
    },
    unsupportedFormattingFlags: Array.from(acc.unsupportedFlags),
    revisions: acc.revisions,
    referencedFootnoteIds: [...acc.footnoteIds],
    referencedEndnoteIds: [...acc.endnoteIds],
    footnoteId: null,
    endnoteId: null,
    noteKind: null,
    parentBlockId: null,
    tableMetadata: null,
    preservationStatus,
    notes,
  });

  // Immediately append any referenced footnotes and endnotes in deterministic order
  emitLinkedNotes(state, sourceBlockId, acc.footnoteIds, acc.endnoteIds);
}

export function accountTableBlock(
  state: DocxAccountingState,
  tblSummary: TableExtractionSummary
): void {
  state.blockCounter++;
  const sourceBlockId = `block-${state.blockCounter}`;
  accumulateRevisionCounts(state, tblSummary.revisions);
  const tableNotes: string[] = [];
  const warnMsg = `${sourceBlockId}: Tablo yapısı (${tblSummary.rows} satır x ${tblSummary.cols} sütun) tespit edildi. InDesign tablo stili eşleştirmesi için inceleme gerekir.`;
  state.warnings.push(warnMsg);
  tableNotes.push(warnMsg);

  for (const rId of tblSummary.embedRelIds) {
    const rel = state.relEntries.get(rId);
    recordEmbeddedImage(state, rId, rel, tblSummary.text.trim() || null, true);
  }
  if (tblSummary.hasMath) {
    const mathMsg = `${sourceBlockId}: Tablo hücresinde Word matematiksel denklem (oMath) öğesi tespit edildi; manuel kontrol gerekir.`;
    state.warnings.push(mathMsg);
    tableNotes.push(mathMsg);
  }
  if (tblSummary.unsupportedFlags.length > 0) {
    const flagMsg = `${sourceBlockId}: Tablo içi ek/desteklenmeyen yapı bayrakları tespit edildi (${tblSummary.unsupportedFlags.join(', ')}).`;
    state.warnings.push(flagMsg);
    tableNotes.push(flagMsg);
  }

  const tablePreservationStatus: ContentSegment['preservationStatus'] =
    tblSummary.hasMath ||
    tblSummary.hasUnsupportedConstruct ||
    tblSummary.unsupportedFlags.some(isUnsupportedConstructFlag)
      ? 'unsupported'
      : 'review-required';

  state.segments.push({
    sourceBlockId,
    orderIndex: state.segments.length,
    role: 'table',
    styleName: 'TableGrid',
    headingLevel: null,
    text: tblSummary.text || '[Boş Tablo]',
    charCount: tblSummary.text.length,
    wordCount: countWords(tblSummary.text),
    inlineFormatting: {
      hasBold: tblSummary.hasBold,
      hasItalic: tblSummary.hasItalic,
      hasUnderline: tblSummary.hasUnderline,
      hasLinks: tblSummary.hasLinks,
      hasFootnoteRefs: tblSummary.footnoteIds.length > 0,
      hasEndnoteRefs: tblSummary.endnoteIds.length > 0,
      isPartialRunFormatting: false,
    },
    paragraphFormatting: {
      alignment: null,
      hasParagraphDefaultBold: false,
      hasParagraphDefaultItalic: false,
    },
    unsupportedFormattingFlags: tblSummary.unsupportedFlags,
    revisions: tblSummary.revisions,
    referencedFootnoteIds: [...tblSummary.footnoteIds],
    referencedEndnoteIds: [...tblSummary.endnoteIds],
    footnoteId: null,
    endnoteId: null,
    noteKind: null,
    parentBlockId: null,
    tableMetadata: {
      rows: tblSummary.rows,
      cols: tblSummary.cols,
    },
    preservationStatus: tablePreservationStatus,
    notes: tableNotes,
  });

  // Immediately append any footnotes or endnotes referenced inside table cells
  emitLinkedNotes(state, sourceBlockId, tblSummary.footnoteIds, tblSummary.endnoteIds);
}

export function accountUnsupportedTopLevelBlock(
  state: DocxAccountingState,
  tag: string
): void {
  state.blockCounter++;
  const sourceBlockId = `block-${state.blockCounter}`;
  const warnMsg = `${sourceBlockId}: Desteklenmeyen üst düzey DOCX yapı öğesi (<${tag}>) tespit edildi.`;
  state.warnings.push(warnMsg);
  state.segments.push({
    sourceBlockId,
    orderIndex: state.segments.length,
    role: 'unsupported',
    styleName: tag,
    headingLevel: null,
    text: `[Desteklenmeyen Yapı: <${tag}>]`,
    charCount: 0,
    wordCount: 0,
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      isPartialRunFormatting: false,
    },
    paragraphFormatting: {
      alignment: null,
      hasParagraphDefaultBold: false,
      hasParagraphDefaultItalic: false,
    },
    unsupportedFormattingFlags: [tag],
    revisions: [],
    referencedFootnoteIds: [],
    footnoteId: null,
    parentBlockId: null,
    tableMetadata: null,
    preservationStatus: 'unsupported',
    notes: [warnMsg],
  });
}

function emitUnlinkedFootnotes(state: DocxAccountingState): void {
  // Account for any unreferenced footnotes in word/footnotes.xml so no footnote prose is silently lost
  for (const [fnId, fnData] of state.footnoteDataById.entries()) {
    if (!state.consumedFootnoteIds.has(fnId)) {
      state.unlinkedFootnotesCount++;
      state.footnotesDetected++;
      state.blockCounter++;
      const fnBlockId = `block-${state.blockCounter}`;
      accumulateRevisionCounts(state, fnData.revisions);
      const warnMsg = `${fnBlockId}: word/footnotes.xml içinde yer alan #${fnId} numaralı dipnot ana metindeki hiçbir paragraf tarafından referans alınmıyor (bağsız dipnot).`;
      state.warnings.push(warnMsg);
      appendNoteSegment(state, {
        blockId: fnBlockId,
        kind: 'footnote',
        noteId: fnId,
        styleName: `Unlinked Footnote #${fnId}`,
        noteData: fnData,
        unsupportedFormattingFlags: ['unlinkedFootnote', ...fnData.unsupportedFlags],
        parentBlockId: null,
        notes: [warnMsg],
      });
    }
  }
}

function emitLinkedEndnotes(state: DocxAccountingState): void {
  // Emit linked endnotes at the end of the document in deterministic reference order
  for (const { parentBlockId, endnoteId: enId } of state.pendingEndnoteRefs) {
    const enData = state.endnoteDataById.get(enId);
    if (enData) {
      state.endnotesDetected++;
      state.blockCounter++;
      const enBlockId = `block-${state.blockCounter}`;
      accumulateRevisionCounts(state, enData.revisions);
      for (const rId of enData.embedRelIds) {
        const rel = enData.rels.get(rId) ?? state.relEntries.get(rId);
        recordEmbeddedImage(state, rId, rel, enData.text.trim() || null);
      }

      appendNoteSegment(state, {
        blockId: enBlockId,
        kind: 'endnote',
        noteId: enId,
        styleName: `Endnote #${enId}`,
        noteData: enData,
        unsupportedFormattingFlags: enData.unsupportedFlags,
        parentBlockId,
        notes: [`Üst blok ${parentBlockId} içindeki #${enId} numaralı sonnot metni.`],
      });
    } else {
      const missingMsg = `${parentBlockId}: Paragraf içinde referans verilen #${enId} numaralı sonnot "word/endnotes.xml" içinde bulunamadı.`;
      state.warnings.push(missingMsg);
    }
  }
}

function emitUnlinkedEndnotes(state: DocxAccountingState): void {
  // Account for any unreferenced endnotes in word/endnotes.xml so no endnote prose is silently lost
  for (const [enId, enData] of state.endnoteDataById.entries()) {
    if (!state.consumedEndnoteIds.has(enId)) {
      state.unlinkedEndnotesCount++;
      state.endnotesDetected++;
      state.blockCounter++;
      const enBlockId = `block-${state.blockCounter}`;
      accumulateRevisionCounts(state, enData.revisions);
      const warnMsg = `${enBlockId}: word/endnotes.xml içinde yer alan #${enId} numaralı sonnot ana metindeki hiçbir paragraf tarafından referans alınmıyor (bağsız sonnot).`;
      state.warnings.push(warnMsg);
      appendNoteSegment(state, {
        blockId: enBlockId,
        kind: 'endnote',
        noteId: enId,
        styleName: `Unlinked Endnote #${enId}`,
        noteData: enData,
        unsupportedFormattingFlags: ['unlinkedEndnote', ...enData.unsupportedFlags],
        parentBlockId: null,
        notes: [warnMsg],
      });
    }
  }
}

export function emitTrailingNotes(state: DocxAccountingState): void {
  emitUnlinkedFootnotes(state);
  emitLinkedEndnotes(state);
  emitUnlinkedEndnotes(state);
}

export function inferEditorialType(segments: ContentSegment[]): EditorialContentRole {
  const bodySegments = segments.filter((s) => s.role === 'body' || s.role === 'lead');
  const fullText = segments.map((s) => s.text).join('\n');

  const speakerLines = bodySegments.filter((s) =>
    /^([A-ZÇĞİÖŞÜ][a-zçğıöşüA-ZÇĞİÖŞÜ\s.]{1,28})\s*:\s+\S/.test(s.text.trim())
  );
  if (speakerLines.length >= 2 || /söyleşi|röportaj/i.test(fullText)) {
    return 'interview';
  }
  if (
    bodySegments.length >= 4 &&
    bodySegments.every((s) => s.wordCount > 0 && s.wordCount <= 14)
  ) {
    return 'poetry';
  }
  if (/kitap incelemesi|eleştiri|isbn|yayınları/i.test(fullText)) {
    return 'review';
  }
  if (/dosya|özel bölüm/i.test(fullText)) {
    return 'dossier';
  }
  return 'essay';
}

export function buildLossAccounting(
  state: DocxAccountingState,
  embeddedMediaCount: number
): StructuredArticle['lossAccounting'] {
  const preservedBlocks = state.segments.filter(
    (s) => s.preservationStatus === 'preserved'
  ).length;
  const reviewRequiredBlocks = state.segments.filter(
    (s) => s.preservationStatus === 'review-required'
  ).length;
  const unsupportedBlocks = state.segments.filter(
    (s) => s.preservationStatus === 'unsupported'
  ).length;

  const totalCharactersExtracted = state.segments.reduce((sum, s) => sum + s.charCount, 0);
  const totalWordsExtracted = state.segments.reduce((sum, s) => sum + s.wordCount, 0);

  return {
    totalSourceBlocks: state.segments.length,
    preservedBlocks,
    reviewRequiredBlocks,
    unsupportedBlocks,
    totalCharactersExtracted,
    totalWordsExtracted,
    footnotesDetected: state.footnotesDetected,
    unlinkedFootnotesCount: state.unlinkedFootnotesCount,
    endnotesDetected: state.endnotesDetected,
    unlinkedEndnotesCount: state.unlinkedEndnotesCount,
    trackedInsertionsCount: state.trackedInsertionsCount,
    trackedDeletionsCount: state.trackedDeletionsCount,
    tablesDetected: state.tablesDetected,
    embeddedMediaCount,
    warnings: state.warnings,
  };
}
