import type { ManuscriptReconciliationReport } from '../../packages/docx-core/src/index.ts';
import { buildDocxContentLedger } from '../../packages/docx-core/src/content-ledger.ts';
import { editableWord } from './production/editable-word.ts';
import { editorialFindingLabel } from '../../packages/contracts/src/editorial-findings.ts';
import type { StructuredArticle, UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

type CompiledResult = Awaited<ReturnType<typeof compileArticleForComposition>>;
type CompiledIr = CompiledResult['compilation']['ir'];
type CompiledBlock = CompiledIr['blocks'][number];
type ParagraphBlock = Extract<CompiledBlock, { kind: 'paragraph' }>;
type TableBlock = Extract<CompiledBlock, { kind: 'table' }>;
type WordReviewMaterial = Awaited<ReturnType<typeof wordReviewMaterial>>;

interface WordSourceRef {
  repo: ProjectRepository;
  projectId: string;
  fileId: string;
  sourceSha256: string;
}

interface ReviewBundleWriter {
  size: number;
  entries: Array<{ name: string; sha256: string; bytes: number }>;
  add: (name: string, content: string) => void;
}

const MAX_REVIEW_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_EDITABLE_RTF_TOTAL_BYTES = 48 * 1024 * 1024;
const ALLOWED_WORD_STATUSES = new Set(['parsed', 'partially-parsed']);
const BLOCK_KIND_LABELS = {
  paragraph: 'Paragraf',
  table: 'Tablo',
  unsupported: 'Desteklenmeyen yapı',
} as const;

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function wordImportRisks(text: string) {
  let maxNonbreakingSpan = 0;
  for (const part of text.split(/[ \t\r\n]+/)) {
    if (/[\u00a0\u202f]/u.test(part)) {
      maxNonbreakingSpan = Math.max(maxNonbreakingSpan, Array.from(part).length);
    }
  }
  return { straightQuotes: (text.match(/["']/g) ?? []).length, maxNonbreakingSpan };
}

function isValidWordFileRecord(
  file: UploadedFileRecord | undefined,
  ref: WordSourceRef,
): file is UploadedFileRecord {
  if (!file || file.projectId !== ref.projectId) return false;
  if (file.kind !== 'docx' || file.isSampleData) return false;
  if (!ALLOWED_WORD_STATUSES.has(file.status)) return false;
  return file.sha256 === ref.sourceSha256;
}

function isMatchingArticleRecord(
  article: StructuredArticle | undefined,
  ref: WordSourceRef,
): article is StructuredArticle {
  if (!article || article.sourceFileId !== ref.fileId) return false;
  return article.sourceSha256 === ref.sourceSha256;
}

function isMatchingSourceBytes(
  bytes: Buffer | undefined,
  file: UploadedFileRecord,
  ref: WordSourceRef,
): bytes is Buffer {
  if (!bytes || bytes.length !== file.sizeBytes) return false;
  return hash(bytes) === ref.sourceSha256;
}

function loadValidatedWordSource(ref: WordSourceRef): { article: StructuredArticle; bytes: Buffer } {
  const file = ref.repo.getFile(ref.fileId);
  const article = ref.repo.getArticleByFileId(ref.fileId);
  const bytes = ref.repo.getFileBuffer(ref.fileId);
  if (!isValidWordFileRecord(file, ref)) throw new Error('SOURCE_UNAVAILABLE');
  if (!isMatchingArticleRecord(article, ref)) throw new Error('SOURCE_UNAVAILABLE');
  if (!isMatchingSourceBytes(bytes, file, ref)) throw new Error('SOURCE_UNAVAILABLE');
  return { article, bytes };
}

function isEligibleProjectImage(image: UploadedFileRecord): boolean {
  if (image.kind !== 'image') return false;
  if (image.isSampleData) return false;
  return image.status === 'parsed';
}

function indexProjectImages(ref: WordSourceRef): Map<string, string[]> {
  const projectImages = new Map<string, string[]>();
  for (const image of ref.repo.getProjectOverview(ref.projectId)?.files ?? []) {
    if (!isEligibleProjectImage(image)) continue;
    const list = projectImages.get(image.sha256) ?? [];
    list.push(image.fileId);
    projectImages.set(image.sha256, list);
  }
  return projectImages;
}

function countTableMetrics(table: TableBlock['table']): { rows: number; cells: number; nestedTables: number } {
  let cells = 0;
  let nestedTables = 0;
  for (const tableRow of table.rows) {
    cells += tableRow.cells.length;
    for (const cell of tableRow.cells) nestedTables += cell.nestedTables.length;
  }
  return { rows: table.rows.length, cells, nestedTables };
}

function summarizeReviewBlock(block: CompiledBlock, index: number) {
  const row = {
    position: index + 1,
    kind: block.kind,
    classification: block.classification,
    unsupported: block.unsupportedConstructs.length,
    rows: 0,
    cells: 0,
    nestedTables: 0,
    fields: 0,
    links: 0,
    revisions: 0,
    media: 0,
    notes: 0,
  };
  if (block.kind === 'paragraph') {
    row.fields = block.fieldReferences.length;
    row.links = block.hyperlinks.length;
    row.revisions = block.revisions.length;
    row.media = block.media.length;
    row.notes = block.noteReferences.length;
    const hasNotableFeature =
      row.fields + row.links + row.revisions + row.media + row.notes + row.unsupported > 0;
    return !hasNotableFeature && block.classification === 'supported-text' ? [] : [row];
  }
  if (block.kind === 'table') {
    Object.assign(row, countTableMetrics(block.table));
  }
  return [row];
}

function accumulateBodyImportRisks(blocks: readonly CompiledBlock[]) {
  return blocks.reduce(
    (total, block) => {
      const risk = wordImportRisks(block.text);
      total.straightQuotes += risk.straightQuotes;
      total.maxNonbreakingSpan = Math.max(total.maxNonbreakingSpan, risk.maxNonbreakingSpan);
      return total;
    },
    { straightQuotes: 0, maxNonbreakingSpan: 0 },
  );
}

function mapReviewNotes(ir: CompiledIr) {
  return ir.notes.references.map((r) => ({
    kind: r.kind,
    position: r.source.blockOrder + 1,
    anchor: r.source.anchorCodePoint,
    validAnchor: r.source.anchorValid,
    resolution: r.resolution,
    inTable: r.source.tableCoordinates !== null,
  }));
}

function mapReviewMedia(ir: CompiledIr, projectImages: ReadonlyMap<string, string[]>) {
  return ir.mediaLibrary.assets.map((asset) => {
    const matches = asset.sha256 ? projectImages.get(asset.sha256) ?? [] : [];
    return {
      sha256: asset.sha256,
      occurrences: asset.occurrences.length,
      captionCandidates: asset.captions.length,
      firstPositions: asset.occurrences.slice(0, 5).map((o) => o.sourceOrder + 1),
      rights: asset.rights.status,
      status: asset.preparationStatus,
      projectMatches: matches.length,
      fileId: matches.length === 1 ? matches[0] : null,
    };
  });
}

function buildReviewSummary(params: {
  ir: CompiledIr;
  lossReport: CompiledResult['lossReport'];
  coverage: CompiledResult['coverage'];
  objects: ReturnType<typeof summarizeReviewBlock>;
  notes: ReturnType<typeof mapReviewNotes>;
  media: ReturnType<typeof mapReviewMedia>;
  sourceSha256: string;
}) {
  const { ir, lossReport, coverage, objects, notes, media, sourceSha256 } = params;
  return {
    bodyImportRisks: accumulateBodyImportRisks(ir.blocks),
    sourceSha256,
    fragmentCount: coverage.reviewFragments.length,
    omittedFragments: coverage.omittedFragments,
    editorialFindings: coverage.findings,
    disposition: lossReport.overallDisposition,
    sourceBlocks: ir.blocks.length,
    objects: objects.length,
    tables: objects.filter((o) => o.kind === 'table').length,
    noteDefinitions: ir.notes.definitions.length,
    references: notes.length,
    noteIssues: ir.notes.issues.length,
    unlinkedNotes: ir.notes.unlinkedNotes.length,
    assets: media.length,
    links: objects.reduce((n, o) => n + o.links, 0),
    revisions: objects.reduce((n, o) => n + o.revisions, 0),
    unsupportedBlocks: ir.accounting.unsupportedBlocks,
    placementVerified: false,
  };
}

async function compileValidatedWordSource(ref: WordSourceRef) {
  const { article, bytes } = loadValidatedWordSource(ref);
  const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  if (artifact.compilation.ir.fingerprints.sourceBytesSha256 !== ref.sourceSha256) throw new Error('SOURCE_CHANGED');
  return { bytes, artifact };
}

export async function wordNativeTransferReview(repo: ProjectRepository, projectId: string, fileId: string, sourceSha256: string) {
  const { bytes, artifact } = await compileValidatedWordSource({ repo, projectId, fileId, sourceSha256 });
  const { reviewNativeTransfer } = await import('./production/native-word-transfer-review.ts');
  return reviewNativeTransfer(bytes, artifact);
}

async function buildWordReviewMaterialCore(
  repo: ProjectRepository,
  projectId: string,
  fileId: string,
  sourceSha256: string,
) {
  const ref: WordSourceRef = { repo, projectId, fileId, sourceSha256 };
  const { bytes, artifact } = await compileValidatedWordSource(ref);
  const {
    compilation: { ir },
    lossReport,
    lossReportDigest,
    coverage,
    reconciliation,
  } = artifact;

  const projectImages = indexProjectImages(ref);
  const notes = mapReviewNotes(ir);
  const media = mapReviewMedia(ir, projectImages);
  const objects = ir.blocks.flatMap((block, index) => summarizeReviewBlock(block, index));
  const summary = buildReviewSummary({
    ir,
    lossReport,
    coverage,
    objects,
    notes,
    media,
    sourceSha256,
  });
  const noteSources = ir.notes.definitions.length ? (await buildDocxContentLedger(bytes)).notes : [];
  return {
    material: {
      noteSources,
      summary,
      notes,
      media,
      objects,
      reviewFragments: coverage.reviewFragments,
      textBoxes: coverage.textBoxes.rows,
      omittedTextBoxes: coverage.textBoxes.omitted,
      paragraphs: coverage.paragraphs,
      ir,
      lossReport,
      lossReportDigest,
    },
    reconciliation,
  };
}

export async function wordReviewMaterial(
  repo: ProjectRepository,
  projectId: string,
  fileId: string,
  sourceSha256: string,
): Promise<Awaited<ReturnType<typeof buildWordReviewMaterialCore>>['material'] & {
  reconciliation?: ManuscriptReconciliationReport;
}> {
  const { material, reconciliation } = await buildWordReviewMaterialCore(repo, projectId, fileId, sourceSha256);
  return {
    ...material,
    reconciliation,
  };
}

function createBundleWriter(zip: JSZip, date: Date): ReviewBundleWriter {
  const writer: ReviewBundleWriter = {
    size: 0,
    entries: [],
    add(name: string, content: string) {
      const bytes = Buffer.from(content, 'utf8');
      writer.size += bytes.length;
      if (writer.size > MAX_REVIEW_BUNDLE_BYTES) throw new Error('REVIEW_TOO_LARGE');
      writer.entries.push({ name, sha256: hash(bytes), bytes: bytes.length });
      zip.file(name, bytes, { date, compression: 'STORE' });
    },
  };
  return writer;
}

function appendParagraphBlockLines(lines: string[], block: ParagraphBlock): void {
  for (const link of block.hyperlinks) {
    lines.push('Bağlantı · ' + link.displayText + ' → ' + (link.target ?? 'çözülemedi'));
  }
  for (const change of block.revisions) {
    lines.push((change.kind === 'insertion' ? 'Eklenen' : 'Silinen') + ' · ' + change.text);
  }
}

function appendTableBlockLines(lines: string[], block: TableBlock): void {
  for (const [r, row] of block.table.rows.entries()) {
    for (const cell of row.cells) {
      lines.push('Satır ' + (r + 1) + ' · Sütun ' + (cell.gridStart + 1) + ' · ' + cell.text);
    }
  }
}

function appendBlockLines(lines: string[], block: CompiledBlock, index: number): void {
  lines.push('[' + (index + 1) + '] ' + BLOCK_KIND_LABELS[block.kind], block.text);
  if (block.kind === 'paragraph') {
    appendParagraphBlockLines(lines, block);
  } else if (block.kind === 'table') {
    appendTableBlockLines(lines, block);
  }
  lines.push('');
}

function appendFragmentLines(lines: string[], material: WordReviewMaterial): void {
  if (!material.reviewFragments.length && !material.summary.omittedFragments) return;
  lines.push(
    '',
    'Ayrı metin parçaları',
    'Denklemlerin matematiksel yapısı ve görsel biçimler burada gösterilmez.',
    'İç içe öğelerde aynı metin birden fazla kez görünebilir. Özgün Word belgesini esas alın.',
  );
  for (const fragment of material.reviewFragments) {
    lines.push(
      '',
      editorialFindingLabel({
        ...fragment,
        count: 1,
        positions: fragment.position ? [fragment.position] : [],
      }),
      fragment.text || 'Metin çıkarılamadı. Özgün öğeyi inceleyin.',
    );
  }
  if (material.summary.omittedFragments) {
    lines.push('İnceleme boyutu sınırını aşan öğe sayısı ' + material.summary.omittedFragments);
  }
}

function writeEditableRtfEntry(params: {
  writer: ReviewBundleWriter;
  material: WordReviewMaterial;
  rtf: string;
  readback: ReturnType<typeof import('./production/w01-note-review/rtf-readback.ts').reconcileEditableRtf>;
  issues: ReturnType<typeof editableWord>['issues'];
  lines: string[];
}): void {
  const { writer, material, rtf, issues, lines } = params;
  writer.add('editable-review.rtf', rtf);
  writer.add(
    'editable-review.json',
    JSON.stringify({
      sourceSha256: material.summary.sourceSha256,
      validationStatus: 'editor-review-required',
      importPreferences: { useTypographersQuotes: false, removeFormatting: false },
      scope: 'text-table-cells-and-note-text',
      readback: params.readback,
      issues,
      sourceFormattingComplete: false,
      mediaIncluded: false,
      fieldsActive: false,
      nativePlacementVerified: false,
    }),
  );
  lines.push(
    '',
    'editable-review.rtf yalnızca düzenlenebilir metin taslağıdır. Kaynak Word ile karşılaştırın.',
    'InDesign Word/RTF içe aktarma ayarlarında otomatik tipografik tırnak dönüşümünü kapatın. Biçimlendirmeyi koruyun.',
    'Yeniden açtıktan sonra düz tırnakları, kesme işaretlerini, bölünemez boşlukları ve taşmaları kontrol edin.',
    'Görselleri ayrıca yerleştirin. Bağlantılar etkin değildir. Tablo biçimini, notları ve özel öğeleri inceleyin.',
  );
}

function appendEditableRtfAttachment(
  writer: ReviewBundleWriter,
  material: WordReviewMaterial,
  lines: string[],
): void {
  try {
    const transfer = editableWord(material);
    if (!transfer.rtf || writer.size + transfer.rtf.length >= MAX_EDITABLE_RTF_TOTAL_BYTES) {
      lines.push('', 'RTF aktarımı yapılamadı. Özgün Word belgesini kullanın.', transfer.reason ?? 'size-limit');
      return;
    }
    writeEditableRtfEntry({ writer, material, rtf: transfer.rtf, readback:transfer.readback, issues: transfer.issues, lines });
  } catch {
    lines.push('', 'Düzenlenebilir ek üretilemedi. Özgün Word belgesini inceleyin.');
  }
}

function writeReviewJsonEntries(writer: ReviewBundleWriter, material: WordReviewMaterial): void {
  const { ir, summary, lossReport } = material;
  if (material.reviewFragments.length || summary.omittedFragments) {
    writer.add(
      'word-fragments.json',
      JSON.stringify({
        validationStatus: 'manual-review-required',
        scope: 'text-only-excerpts',
        omitted: summary.omittedFragments,
        fragments: material.reviewFragments,
      }),
    );
  }
  writer.add('source-paragraphs.json', JSON.stringify(material.paragraphs));
  writer.add('blocks.json', JSON.stringify(ir.blocks));
  writer.add('notes.json', JSON.stringify(ir.notes));
  writer.add('media-references.json', JSON.stringify(ir.mediaLibrary));
  writer.add('loss-accounting.json', JSON.stringify(lossReport));
  if (material.reconciliation) {
    writer.add('reconciliation.json', JSON.stringify(material.reconciliation));
  }
}

function buildReviewDocumentLines(material: WordReviewMaterial): string[] {
  const { ir, summary } = material;
  const lines = [
    'Word kaynak incelemesi',
    '',
    'Bu içerik yalnızca yerel editör incelemesi içindir.',
    'Kaynak Word belgesi esas alınmalıdır. Eksik veya desteklenmeyen yapılar için kaynak belgeyi açın.',
    'Bağlantılar ve alan komutları belge verisidir. Otomatik çalıştırmayın.',
    '',
  ];
  if (summary.editorialFindings.length) {
    lines.push('Ayrı inceleme gereken öğeler', ...summary.editorialFindings.map(editorialFindingLabel), '');
  }
  for (const [i, block] of ir.blocks.entries()) {
    appendBlockLines(lines, block, i);
  }
  for (const note of ir.notes.definitions) {
    lines.push(
      (note.kind === 'footnote' ? 'Dipnot ' : 'Sonnot ') + note.id,
      note.text,
      'Bağlı bloklar · ' + note.referencedByBlockIds.join(', '),
      '',
    );
  }
  appendFragmentLines(lines, material);
  return lines;
}

export async function buildWordReviewBundle(material: WordReviewMaterial) {
  const { summary, lossReportDigest } = material;
  const prefix = 'word-review-' + summary.sourceSha256.slice(0, 16);
  const zip = new JSZip();
  const date = new Date('2000-01-01T00:00:00Z');
  const writer = createBundleWriter(zip, date);

  writeReviewJsonEntries(writer, material);
  const lines = buildReviewDocumentLines(material);
  appendEditableRtfAttachment(writer, material, lines);
  writer.add('inceleme.txt', lines.join('\n'));

  zip.file(
    'manifest.json',
    JSON.stringify(
      {
        format: 'folioweave-word-review-v1',
        validationStatus: 'editor-review-required',
        summary,
        lossReportDigest,
        entries: writer.entries,
        sourceIncluded: false,
        mediaBytesIncluded: false,
        nativeLayoutVerified: false,
      },
      null,
      2,
    ),
    { date },
  );
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  return { bytes, sha256: hash(bytes), name: prefix + '.zip' };
}
