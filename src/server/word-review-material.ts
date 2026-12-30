import { buildDocxContentLedger } from '../../packages/docx-core/src/content-ledger.ts';
import { editableWord } from './production/editable-word.ts';
import { editorialFindingLabel } from '../../packages/contracts/src/editorial-findings.ts';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function wordImportRisks(text:string) {
  let maxNonbreakingSpan=0;
  for(const part of text.split(/[ \t\r\n]+/)){
    if(/[\u00a0\u202f]/u.test(part)) maxNonbreakingSpan=Math.max(maxNonbreakingSpan,Array.from(part).length);
  }
  return {straightQuotes:(text.match(/["']/g)??[]).length,maxNonbreakingSpan};
}

export async function wordReviewMaterial(repo: ProjectRepository, projectId: string, fileId: string, sourceSha256: string) {
  const file = repo.getFile(fileId);
  const article = repo.getArticleByFileId(fileId);
  const bytes = repo.getFileBuffer(fileId);
  if (!file || file.projectId !== projectId || file.kind !== 'docx' || file.isSampleData ||
      !['parsed', 'partially-parsed'].includes(file.status) || file.sha256 !== sourceSha256 ||
      !article || article.sourceFileId !== fileId || article.sourceSha256 !== sourceSha256 ||
      !bytes || bytes.length !== file.sizeBytes || hash(bytes) !== sourceSha256) throw new Error('SOURCE_UNAVAILABLE');
  const { compilation: { ir }, lossReport, lossReportDigest, coverage } =
    await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  if (ir.fingerprints.sourceBytesSha256 !== sourceSha256) throw new Error('SOURCE_CHANGED');
  const projectImages = new Map<string, string[]>();
  for (const image of repo.getProjectOverview(projectId)?.files ?? []) {
    if (image.kind !== 'image' || image.isSampleData || image.status !== 'parsed') continue;
    const list = projectImages.get(image.sha256) ?? [];
    list.push(image.fileId);
    projectImages.set(image.sha256, list);
  }
  const notes = ir.notes.references.map(r => ({
    kind: r.kind, position: r.source.blockOrder + 1, anchor: r.source.anchorCodePoint,
    validAnchor: r.source.anchorValid, resolution: r.resolution, inTable: r.source.tableCoordinates !== null,
  }));
  const media = ir.mediaLibrary.assets.map(asset => {
    const matches = asset.sha256 ? projectImages.get(asset.sha256) ?? [] : [];
    return { sha256: asset.sha256, occurrences: asset.occurrences.length, captionCandidates: asset.captions.length,
      firstPositions: asset.occurrences.slice(0, 5).map(o => o.sourceOrder + 1), rights: asset.rights.status,
      status: asset.preparationStatus, projectMatches: matches.length, fileId: matches.length === 1 ? matches[0] : null };
  });
  const objects = ir.blocks.flatMap((block, index) => {
    const row = { position: index + 1, kind: block.kind, classification: block.classification,
      unsupported: block.unsupportedConstructs.length, rows: 0, cells: 0, nestedTables: 0,
      fields: 0, links: 0, revisions: 0, media: 0, notes: 0 };
    if (block.kind === 'paragraph') {
      row.fields = block.fieldReferences.length;
      row.links = block.hyperlinks.length;
      row.revisions = block.revisions.length;
      row.media = block.media.length;
      row.notes = block.noteReferences.length;
      if (!(row.fields || row.links || row.revisions || row.media || row.notes || row.unsupported) &&
          block.classification === 'supported-text') return [];
    } else if (block.kind === 'table') {
      row.rows = block.table.rows.length;
      for (const r of block.table.rows) {
        row.cells += r.cells.length;
        for (const cell of r.cells) row.nestedTables += cell.nestedTables.length;
      }
    }
    return [row];
  });
  const risks=ir.blocks.reduce((total,b)=>{
    const risk=wordImportRisks(b.text);
    total.straightQuotes+=risk.straightQuotes;
    total.maxNonbreakingSpan=Math.max(total.maxNonbreakingSpan,risk.maxNonbreakingSpan);
    return total;
  },{straightQuotes:0,maxNonbreakingSpan:0});
  const summary = { bodyImportRisks:risks, sourceSha256, fragmentCount: coverage.reviewFragments.length, omittedFragments: coverage.omittedFragments, editorialFindings: coverage.findings, disposition: lossReport.overallDisposition, sourceBlocks: ir.blocks.length,
    objects: objects.length, tables: objects.filter(o => o.kind === 'table').length,
    noteDefinitions: ir.notes.definitions.length, references: notes.length, noteIssues: ir.notes.issues.length,
    unlinkedNotes: ir.notes.unlinkedNotes.length, assets: media.length,
    links: objects.reduce((n, o) => n + o.links, 0), revisions: objects.reduce((n, o) => n + o.revisions, 0),
    unsupportedBlocks: ir.accounting.unsupportedBlocks, placementVerified: false };
  const noteSources=ir.notes.definitions.length ? (await buildDocxContentLedger(bytes)).notes : [];
  return { noteSources, summary, notes, media, objects, reviewFragments: coverage.reviewFragments, paragraphs: coverage.paragraphs, ir, lossReport, lossReportDigest };
}

export async function buildWordReviewBundle(material: Awaited<ReturnType<typeof wordReviewMaterial>>) {
  const { ir, summary, lossReport, lossReportDigest } = material;
  const prefix = 'word-review-' + summary.sourceSha256.slice(0, 16);
  const zip = new JSZip();
  const date = new Date('2000-01-01T00:00:00Z');
  const entries: Array<{ name: string; sha256: string; bytes: number }> = [];
  let size = 0;
  function add(name: string, content: string) {
    const bytes = Buffer.from(content, 'utf8');
    size += bytes.length;
    if (size > 64 * 1024 * 1024) throw new Error('REVIEW_TOO_LARGE');
    entries.push({ name, sha256: hash(bytes), bytes: bytes.length });
    zip.file(name, bytes, { date, compression: 'STORE' });
  }
  if (material.reviewFragments.length || summary.omittedFragments) {
    add('word-fragments.json', JSON.stringify({ validationStatus: 'manual-review-required',
      scope: 'text-only-excerpts', omitted: summary.omittedFragments, fragments: material.reviewFragments }));
  }
  add('source-paragraphs.json', JSON.stringify(material.paragraphs));
  add('blocks.json', JSON.stringify(ir.blocks));
  add('notes.json', JSON.stringify(ir.notes));
  add('media-references.json', JSON.stringify(ir.mediaLibrary));
  add('loss-accounting.json', JSON.stringify(lossReport));
  const lines = ['Word kaynak incelemesi', '', 'Bu içerik yalnızca yerel editör incelemesi içindir.',
    'Kaynak Word belgesi esas alınmalıdır. Eksik veya desteklenmeyen yapılar için kaynak belgeyi açın.',
    'Bağlantılar ve alan komutları belge verisidir. Otomatik çalıştırmayın.', ''];
  if (summary.editorialFindings.length) {
    lines.push('Ayrı inceleme gereken öğeler', ...summary.editorialFindings.map(editorialFindingLabel), '');
  }
  for (const [i, block] of ir.blocks.entries()) {
    lines.push('[' + (i + 1) + '] ' + ({ paragraph: 'Paragraf', table: 'Tablo', unsupported: 'Desteklenmeyen yapı' })[block.kind],
      block.text);
    if (block.kind === 'paragraph') {
      for (const link of block.hyperlinks) lines.push('Bağlantı · ' + link.displayText + ' → ' + (link.target ?? 'çözülemedi'));
      for (const change of block.revisions) lines.push((change.kind === 'insertion' ? 'Eklenen' : 'Silinen') + ' · ' + change.text);
    }
    if (block.kind === 'table') for (const [r, row] of block.table.rows.entries()) {
      for (const cell of row.cells) lines.push('Satır ' + (r + 1) + ' · Sütun ' + (cell.gridStart + 1) + ' · ' + cell.text);
    }
    lines.push('');
  }
  for (const note of ir.notes.definitions) lines.push((note.kind === 'footnote' ? 'Dipnot ' : 'Sonnot ') + note.id,
    note.text, 'Bağlı bloklar · ' + note.referencedByBlockIds.join(', '), '');
  if (material.reviewFragments.length || summary.omittedFragments) {
    lines.push('', 'Ayrı metin parçaları', 'Denklemlerin matematiksel yapısı ve görsel biçimler burada gösterilmez.',
      'İç içe öğelerde aynı metin birden fazla kez görünebilir. Özgün Word belgesini esas alın.');
    for (const fragment of material.reviewFragments) {
      lines.push('', editorialFindingLabel({ ...fragment, count: 1, positions: fragment.position ? [fragment.position] : [] }),
        fragment.text || 'Metin çıkarılamadı. Özgün öğeyi inceleyin.');
    }
    if (summary.omittedFragments) lines.push('İnceleme boyutu sınırını aşan öğe sayısı ' + summary.omittedFragments);
  }
  try {
    const transfer=editableWord(material);
    if (transfer.rtf && size+transfer.rtf.length<48*1024*1024) {
      add('editable-review.rtf',transfer.rtf);
      add('editable-review.json',JSON.stringify({sourceSha256:summary.sourceSha256,validationStatus:'editor-review-required',
        importPreferences:{useTypographersQuotes:false,removeFormatting:false},
        scope:'text-table-cells-and-note-text',issues:transfer.issues,sourceFormattingComplete:false,
        mediaIncluded:false,fieldsActive:false,nativePlacementVerified:false}));
      lines.push('', 'editable-review.rtf yalnızca düzenlenebilir metin taslağıdır. Kaynak Word ile karşılaştırın.',
        'InDesign Word/RTF içe aktarma ayarlarında otomatik tipografik tırnak dönüşümünü kapatın. Biçimlendirmeyi koruyun.',
        'Yeniden açtıktan sonra düz tırnakları, kesme işaretlerini, bölünemez boşlukları ve taşmaları kontrol edin.',
        'Görselleri ayrıca yerleştirin. Bağlantılar etkin değildir. Tablo biçimini, notları ve özel öğeleri inceleyin.');
    } else lines.push('', 'RTF aktarımı yapılamadı. Özgün Word belgesini kullanın.',transfer.reason??'size-limit');
  } catch { lines.push('', 'Düzenlenebilir ek üretilemedi. Özgün Word belgesini inceleyin.'); }
  add('inceleme.txt', lines.join('\n'));
  zip.file('manifest.json', JSON.stringify({ format: 'folioweave-word-review-v1', validationStatus: 'editor-review-required',
    summary, lossReportDigest, entries, sourceIncluded: false, mediaBytesIncluded: false, nativeLayoutVerified: false }, null, 2), { date });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  return { bytes, sha256: hash(bytes), name: prefix + '.zip' };
}
