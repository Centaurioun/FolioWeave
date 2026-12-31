import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  compileDocxFidelity,
  isMetadataOnlySpacerBlock,
  isMetadataOnlySpacerConstruct,
  parseDocxBuffer,
  reconcileDocxCompilation,
  projectAgentSafeReconciliationSummary,
} from '../packages/docx-core/src/index.ts';
import { editorialCoverage } from '../packages/docx-core/src/editorial-coverage.ts';
import {
  bindInboxManuscriptSnapshot,
  readInboxSelectionBound,
} from '../src/server/agent-inbox-source.ts';
import {
  inspectInboxManuscript,
  inspectProjectManuscriptDetailed,
  summarizeInboxManuscript,
} from '../src/server/manuscript-readiness.ts';
import { manuscriptWindow } from '../src/server/production/manuscripts.ts';
import {
  compileArticleForComposition,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';
import { buildWordReviewBundle, wordReviewMaterial } from '../src/server/word-review-material.ts';
import { associateWordMediaLibrary } from '../src/server/word-image-export.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function buildDocx(parts: {
  bodyXml: string;
  footnotesXml?: string;
  endnotesXml?: string;
  headerXml?: string;
  footerXml?: string;
  commentsXml?: string;
  relsXml?: string;
  media?: Record<string, Buffer>;
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>${parts.bodyXml}</w:body>
</w:document>`,
  );
  if (parts.footnotesXml) zip.file('word/footnotes.xml', parts.footnotesXml);
  if (parts.endnotesXml) zip.file('word/endnotes.xml', parts.endnotesXml);
  if (parts.headerXml) zip.file('word/header1.xml', parts.headerXml);
  if (parts.footerXml) zip.file('word/footer1.xml', parts.footerXml);
  if (parts.commentsXml) zip.file('word/comments.xml', parts.commentsXml);
  if (parts.relsXml) zip.file('word/_rels/document.xml.rels', parts.relsXml);
  for (const [name, buf] of Object.entries(parts.media ?? {})) {
    zip.file(`word/media/${name}`, buf);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('M2: shared snapshot & SHA-256 digest bind review_inbox_manuscripts, inspect_inbox_manuscript, and manuscriptWindow', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m2-snap-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inboxDir = path.join(root, 'inbox');
  const dataDir = path.join(root, 'workspace');
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const docxBytes = await buildDocx({
    bodyXml: '<w:p><w:r><w:t>İstanbul Şiiri</w:t></w:r></w:p>',
  });
  const docPath = path.join(inboxDir, 'siir.docx');
  await writeFile(docPath, docxBytes);
  const { computeOpenFileReference } = await import('../src/server/agent-inbox-source.ts');
  const stat = await lstat(docPath, { bigint: true });
  const ref = computeOpenFileReference({ name: 'siir.docx' }, stat);
  const docSha = sha256(docxBytes);
  const snapshot = sha256(`snap:${ref}:${docSha}`);

  const loaded = await readInboxSelectionBound(
    { root: inboxDir, workspace: dataDir, name: 'siir.docx', reference: ref },
    docSha,
  );
  assert.equal(loaded.sha256, docSha);
  await assert.rejects(
    readInboxSelectionBound(
      { root: inboxDir, workspace: dataDir, name: 'siir.docx', reference: ref },
      '0'.repeat(64),
    ),
    /INBOX_SOURCE_CHANGED/,
  );

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-1',
    sourceFileId: ref,
    fileName: 'siir.docx',
  });
  const summary = await summarizeInboxManuscript(ref, docSha, article, docxBytes, snapshot);
  const detail = await inspectInboxManuscript(ref, docSha, article, docxBytes, 0, { snapshot });
  const binding = bindInboxManuscriptSnapshot(snapshot, ref, docSha);

  assert.equal(summary.snapshotBinding.bindingDigest, binding.bindingDigest);
  assert.equal(detail.snapshotBinding.bindingDigest, binding.bindingDigest);
  assert.equal(summary.snapshotBinding.inspectionDigest, detail.snapshotBinding.inspectionDigest);
  assert.equal(summary.snapshotBinding.reconciliationDigest, detail.snapshotBinding.reconciliationDigest);
  assert.deepEqual(summary.groups, detail.reviewGroups.map((g) => g.group));
  assert.equal(summary.status, detail.status);

  // Project repository manuscriptWindow binding
  const repo = await createLeasedTestProjectRepository(dataDir);
  t.after(() => releaseLeasedTestProjectRepository(repo));
  await repo.ensureInitialized();
  const { projectId } = await repo.createProject({ name: 'M2 Snap', publicationTitle: 'Dergi' });
  const ingested = await repo.ingestBuffer(projectId, 'siir.docx', docxBytes, false);
  const plan = repo.getWorkspaceSnapshot(projectId)!.issuePlans[0]!;
  const updatedPlan = {
    ...plan,
    version: plan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: [{
      articleId: ingested.article!.articleId,
      position: 1,
      sectionLabel: 'Şiir',
      archetypeCandidates: ['poem'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'inferred' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  await repo.saveIssuePlan(updatedPlan);

  const win = await manuscriptWindow(repo, updatedPlan, 0);
  const detailed = await inspectProjectManuscriptDetailed(repo, projectId, ingested.file.fileId);
  assert.ok(detailed);
  assert.equal(win.items[0]!.snapshotBinding.snapshot, win.snapshot);
  assert.equal(win.items[0]!.snapshotBinding.reconciliationDigest, detailed.reconciliation?.reconciliationDigest);
  assert.equal(win.items[0]!.sourceSha256, docSha);
});

test('M2: reconciles poetry stanzas, spacer metadata, line/layout breaks, tabs, and Turkish NFC without shifting blocks', async () => {
  const decomposed = 'I\u0307stanbul\u2019da ';
  const precomposed = 'şiir 🌿\t\nsatır';
  const bodyXml = `
    <w:p><w:pPr><w:pStyle w:val="Başlık 1"/></w:pPr><w:r><w:t>Şiir Başlığı</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:lastRenderedPageBreak/><w:proofErr w:type="spellStart"/></w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">${decomposed}</w:t></w:r>
      <w:r><w:t>şiir 🌿</w:t><w:tab/><w:br/><w:t>satır</w:t></w:r>
    </w:p>
    <w:p><w:r><w:br w:type="page"/><w:t>İkinci kıta</w:t></w:r></w:p>
  `;
  const bytes = await buildDocx({ bodyXml });
  const article = await parseDocxBuffer(bytes, {
    articleId: 'poem-1',
    sourceFileId: 'file-poem-1',
    fileName: 'siir.docx',
  });
  const compiled = await compileDocxFidelity(bytes, { articleId: 'poem-1', sourceFileId: 'file-poem-1' });
  const coverage = await editorialCoverage(bytes, compiled.ir.blocks);
  const reconciliation = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article,
    compilation: compiled,
    coverage,
  });

  assert.equal(article.segments[0]!.role, 'headline');
  assert.equal(article.segments[1]!.text, `${decomposed}${precomposed}`);
  assert.equal(reconciliation.unexplainedBlockCount, 0);
  assert.equal(reconciliation.surrogatePairSafe, true);
  assert.equal(reconciliation.combiningMarkBoundarySafe, true);

  // Decomposed block has nfcEquivalent === false while exactTextSha256 !== nfcTextSha256,
  // proving NFC normalization detects combining marks without silently rewriting source prose!
  const stanzaBlock = reconciliation.blocks[2]!;
  assert.equal(stanzaBlock.sourceBlockId, 'block-2');
  assert.equal(stanzaBlock.nfcEquivalent, false);
  assert.notEqual(stanzaBlock.exactTextSha256, stanzaBlock.nfcTextSha256);
  assert.equal(stanzaBlock.nfcTextSha256, sha256(`${decomposed}${precomposed}`.normalize('NFC')));
  assert.notEqual(sha256('I'), sha256('İ'));
  assert.notEqual(sha256('ı'), sha256('i'));

  // Spacer paragraph stays at position 2 without causing paragraph_alignment!
  const readiness = await inspectInboxManuscript('file-poem-1', article.sourceSha256, article, bytes);
  assert.ok(!readiness.issues.some((i) => i.code === 'paragraph_alignment'));
  assert.deepEqual(readiness.issues.find((i) => i.code === 'blank_paragraph')?.firstSourcePositions, [2]);
  assert.ok(reconciliation.blocks[3]!.reviewCategories.includes('spacing'));
});

test('M2: preserves extended inline formatting hints, lists, and valid footnotes/endnotes without false unsupported classification', async () => {
  const bodyXml = `
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:rPr><w:smallCaps/><w:color w:val="AA0000"/><w:highlight w:val="yellow"/><w:rFonts w:ascii="Georgia"/><w:sz w:val="24"/></w:rPr><w:t>Liste maddesi</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>1</w:t><w:footnoteReference w:id="2"/></w:r>
      <w:r><w:rPr><w:caps/><w:vertAlign w:val="subscript"/></w:rPr><w:t>a</w:t><w:endnoteReference w:id="3"/></w:r>
    </w:p>
  `;
  const footnotesXml = `
    <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:footnote w:id="2"><w:p><w:pPr><w:spacing w:after="60"/></w:pPr><w:r><w:footnoteRef/></w:r><w:r><w:t>Dipnot metni.</w:t></w:r></w:p></w:footnote>
    </w:footnotes>
  `;
  const endnotesXml = `
    <w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:endnote w:id="3"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t>Sonnot metni.</w:t></w:r></w:p></w:endnote>
    </w:endnotes>
  `;
  const bytes = await buildDocx({ bodyXml, footnotesXml, endnotesXml });
  const article = await parseDocxBuffer(bytes, { articleId: 'art-hints', sourceFileId: 'f-hints', fileName: 'hints.docx' });
  const compiled = await compileDocxFidelity(bytes);
  const coverage = await editorialCoverage(bytes, compiled.ir.blocks);
  const recon = reconcileDocxCompilation({ sourceSha256: article.sourceSha256, article, compilation: compiled, coverage });

  assert.equal(recon.formattingSummary.smallCapsRuns, 1);
  assert.equal(recon.formattingSummary.allCapsRuns, 1);
  assert.equal(recon.formattingSummary.superscriptRuns, 1);
  assert.equal(recon.formattingSummary.subscriptRuns, 1);
  assert.equal(recon.formattingSummary.coloredRuns, 1);
  assert.equal(recon.formattingSummary.highlightedRuns, 1);
  assert.ok(recon.reviewCategories.includes('lists'));
  assert.ok(recon.reviewCategories.includes('notes'));
  assert.ok(recon.reviewCategories.includes('styles'));
  assert.equal(recon.unexplainedBlockCount, 0);

  // Valid footnote/endnote must be review-required (NOT falsely marked unsupported)
  const noteFindings = compiled.lossReport.findings.filter((f) => f.construct.startsWith('note:'));
  assert.ok(noteFindings.length >= 2);
  assert.ok(noteFindings.every((f) => f.disposition === 'review-required'));
});

test('M2: reconciles tables with header rows, merged cells, images with alt-text, links, fields, RTL/CS, equations, textboxes, comments, and revisions', async (t) => {
  const imageSha = sha256(TINY_PNG);
  const bodyXml = `
    <w:p>
      <w:pPr><w:bidi/></w:pPr>
      <w:bookmarkStart w:id="5" w:name="Bolum"/>
      <w:r><w:rPr><w:rtl/><w:cs/></w:rPr><w:t>Sağdan sola</w:t></w:r>
      <w:bookmarkEnd w:id="5"/>
      <w:hyperlink r:id="rIdLink"><w:r><w:t>Bağlantı</w:t></w:r></w:hyperlink>
      <w:fldSimple w:instr="REF Bolum \\h"><w:r><w:t>Bölüm</w:t></w:r></w:fldSimple>
      <w:commentReference w:id="10"/>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="1" name="Resim1" descr="Alternatif açıklama" title="Görsel Başlığı"/>
            <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
      <w:r><w:t>Şekil 1: Örnek alt yazı.</w:t></w:r>
    </w:p>
    <w:p>
      <w:ins w:id="1" w:author="Editör"><w:r><w:t>Eklenen</w:t></w:r></w:ins>
      <w:del w:id="2" w:author="Editör"><w:r><w:delText>Silinen</w:delText></w:r></w:del>
    </w:p>
    <w:tbl>
      <w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Başlık A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Başlık B</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Birleşik Satır</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  `;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org" TargetMode="External"/>
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.png"/>
</Relationships>`;
  const bytes = await buildDocx({
    bodyXml,
    relsXml,
    headerXml: '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Üstbilgi</w:t></w:r></w:p></w:hdr>',
    footerXml: '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Altbilgi</w:t></w:r></w:p></w:ftr>',
    commentsXml: '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="10" w:author="Editör"><w:p><w:r><w:t>Yorum metni</w:t></w:r></w:p></w:comment></w:comments>',
    media: { 'photo.png': TINY_PNG },
  });

  const article = await parseDocxBuffer(bytes, { articleId: 'rich-1', sourceFileId: 'f-rich', fileName: 'rich.docx' });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const recon = compiled.reconciliation;

  assert.equal(recon.blockDelivery, true);
  assert.equal(recon.unexplainedBlockCount, 0);
  assert.equal(recon.formattingSummary.headerRowsCount, 1);
  assert.equal(recon.formattingSummary.rtlRuns, 1);
  assert.equal(recon.formattingSummary.complexScriptRuns, 1);
  assert.equal(recon.mediaSummary.altTextCount, 1);
  assert.equal(recon.mediaSummary.captionsCount, 1);

  for (const expectedCategory of [
    'direction', 'complexScript', 'bookmarks', 'links', 'fields',
    'images', 'revisions', 'tables',
    'headers', 'footers', 'comments',
  ] as const) {
    assert.ok(recon.reviewCategories.includes(expectedCategory), `Missing reviewCategory: ${expectedCategory}`);
  }

  // Image export preserves alt-text & object title
  const mediaPlan = associateWordMediaLibrary(compiled.compilation.ir, [imageSha]);
  assert.equal(mediaPlan.assets[0]!.altText, 'Alternatif açıklama');
  assert.equal(mediaPlan.assets[0]!.objectTitle, 'Görsel Başlığı');
  assert.equal(mediaPlan.assets[0]!.occurrences[0]!.captions[0]?.text, 'Şekil 1: Örnek alt yazı.');

  // Agent-safe projection never leaks private prose
  const safe = projectAgentSafeReconciliationSummary(recon);
  const safeJson = JSON.stringify(safe);
  assert.doesNotMatch(safeJson, /Sağdan sola|Yorum metni|Üstbilgi|Altbilgi/);

  // Review bundle embeds reconciliation.json
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-m2-rev-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const repo = await createLeasedTestProjectRepository(repoRoot);
  t.after(() => releaseLeasedTestProjectRepository(repo));
  await repo.ensureInitialized();
  const { projectId } = await repo.createProject({ name: 'Review', publicationTitle: 'Dergi' });
  const ingested = await repo.ingestBuffer(projectId, 'rich.docx', bytes, false);
  const mat = await wordReviewMaterial(repo, projectId, ingested.file.fileId, ingested.file.sha256);
  const bundle = await buildWordReviewBundle(mat);
  const loadedZip = await JSZip.loadAsync(bundle.bytes);
  assert.ok(loadedZip.file('reconciliation.json'));

  // Equations & textBoxes are surfaced and block delivery rather than silently passing
  const eqBoxBytes = await buildDocx({
    bodyXml: `
      <w:p><m:oMath><m:r><m:t>x+y</m:t></m:r></m:oMath></w:p>
      <w:p><w:r><w:pict><w:txbxContent><w:p><w:r><w:t>Kutu içi</w:t></w:r></w:p></w:txbxContent></w:pict></w:r></w:p>
    `,
  });
  const eqBoxArticle = await parseDocxBuffer(eqBoxBytes, { articleId: 'eq-1', sourceFileId: 'f-eq', fileName: 'eq.docx' });
  const eqBoxCompiled = await compileArticleForComposition({ article: eqBoxArticle, sourceDocxBytes: eqBoxBytes });
  assert.equal(eqBoxCompiled.reconciliation.blockDelivery, true);
  assert.ok(eqBoxCompiled.reconciliation.reviewCategories.includes('equations'));
  assert.ok(eqBoxCompiled.reconciliation.reviewCategories.includes('textBoxes'));
  assert.doesNotMatch(JSON.stringify(projectAgentSafeReconciliationSummary(eqBoxCompiled.reconciliation)), /Kutu içi|x\+y/);
});

test('M2: zero silent degradation — blocks if compiled output mutates or drops source prose', async () => {
  const bytes = await buildDocx({
    bodyXml: '<w:p><w:r><w:t>Özgün cümle.</w:t></w:r></w:p>',
  });
  const article = await parseDocxBuffer(bytes, { articleId: 'a-mut', sourceFileId: 'f-mut', fileName: 'mut.docx' });
  const compiled = await compileDocxFidelity(bytes);
  const coverage = await editorialCoverage(bytes, compiled.ir.blocks);

  const altered = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article,
    compilation: compiled,
    coverage,
    compiledParagraphs: [{ text: 'Değiştirilmiş cümle.' }],
  });
  assert.equal(altered.unexplainedBlockCount, 1);
  assert.equal(altered.blockDelivery, true);
  assert.equal(altered.blocks[0]!.reconciliationStatus, 'unexplained');
  assert.ok(altered.blocks[0]!.reviewCategories.includes('alignment'));

  // Clean compilation passes validateAndResolveCompiledArticle with full reconciliation
  const compiledArtifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const validated = await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: bytes,
    requested: {
      articleId: article.articleId,
      docxFileId: article.sourceFileId,
      docxSha256: article.sourceSha256,
      targetStoryId: 'u100',
      lossReportDigest: compiledArtifact.lossReportDigest,
      roleStyleMappings: article.segments.map((s) => ({
        role: s.role,
        paragraphStyleId: 'ParagraphStyle/Body',
      })),
      blocks: article.segments.map((s, orderIndex) => ({
        sourceBlockId: s.sourceBlockId,
        orderIndex,
        role: s.role,
        preservationStatus: s.preservationStatus,
      })),
    },
  });
  assert.equal(validated.reconciliation.unexplainedBlockCount, 0);
  assert.equal(validated.reconciliation.reconciledBlockCount, 1);
  assert.equal(validated.reconciliation.blockDelivery, false);
});

test('M2: empty spacer paragraphs with tracked pPrChange, sectionLayout, and standalone embedded object labels stay aligned', async () => {
  const bodyXml = `
    <w:p><w:pPr><w:rPr/><w:pPrChange w:id="1" w:author="Editör" w:date="2026-01-01T00:00:00Z"><w:pPr/></w:pPrChange></w:pPr></w:p>
    <w:p><w:pPr><w:sectPr><w:cols w:num="2"/></w:sectPr></w:pPr><w:r><w:t>İlk bölüm metni.</w:t></w:r></w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="2" name="TekGorsel" descr="Yalnız görsel"/>
            <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p><w:r><w:t>Sonraki paragraf.</w:t></w:r></w:p>
  `;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/only.png"/>
</Relationships>`;
  const bytes = await buildDocx({ bodyXml, relsXml, media: { 'only.png': TINY_PNG } });
  const article = await parseDocxBuffer(bytes, { articleId: 'a-ppr', sourceFileId: 'f-ppr', fileName: 'ppr.docx' });
  const compiled = await compileDocxFidelity(bytes, { articleId: 'a-ppr', sourceFileId: 'f-ppr' });
  const coverage = await editorialCoverage(bytes, compiled.ir.blocks);
  const recon = reconcileDocxCompilation({ sourceSha256: article.sourceSha256, article, compilation: compiled, coverage });

  assert.equal(article.segments.length, 3);
  assert.equal(article.segments[0]!.text, 'İlk bölüm metni.');
  assert.equal(article.segments[1]!.text, '[Gömülü Nesne / Görsel Bloğu]');
  assert.equal(article.segments[2]!.text, 'Sonraki paragraf.');
  assert.equal(recon.unexplainedBlockCount, 0);
  assert.ok(recon.reviewCategories.includes('sectionLayout'));
  assert.ok(recon.reviewCategories.includes('revisions'));
  assert.ok(recon.reviewCategories.includes('images'));
});

test('M2 regression: paragraph with prose + bookmark/image never bypasses text comparison on prose alteration', async () => {
  const bytes = await buildDocx({
    bodyXml: `
      <w:p>
        <w:bookmarkStart w:id="1" w:name="B1"/>
        <w:r><w:t>Yer imli özgün metin.</w:t></w:r>
        <w:bookmarkEnd w:id="1"/>
      </w:p>
      <w:p>
        <w:r>
          <w:drawing>
            <wp:inline>
              <wp:docPr id="2" name="Img2" descr="Açıklama"/>
              <a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>
            </wp:inline>
          </w:drawing>
        </w:r>
        <w:r><w:t>Görselli özgün metin.</w:t></w:r>
      </w:p>
    `,
    relsXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img.png"/>
</Relationships>`,
    media: { 'img.png': TINY_PNG },
  });

  const article = await parseDocxBuffer(bytes, { articleId: 'reg-1', sourceFileId: 'f-reg-1', fileName: 'reg1.docx' });
  const compiled = await compileDocxFidelity(bytes, { articleId: 'reg-1', sourceFileId: 'f-reg-1' });
  const coverage = await editorialCoverage(bytes, compiled.ir.blocks);

  // Mutate segment text on both non-empty blocks; must fail reconciliation despite bookmark & image categories
  const mutatedArticle = {
    ...article,
    segments: article.segments.map((seg, idx) => ({
      ...seg,
      text: idx === 0 ? 'Değişen yer imli metin.' : 'Değişen görselli metin.',
    })),
  };
  const recon = reconcileDocxCompilation({
    sourceSha256: article.sourceSha256,
    article: mutatedArticle,
    compilation: compiled,
    coverage,
  });

  assert.equal(recon.unexplainedBlockCount, 2);
  assert.equal(recon.blockDelivery, true);
  assert.equal(recon.blocks[0]!.reconciliationStatus, 'unexplained');
  assert.equal(recon.blocks[1]!.reconciliationStatus, 'unexplained');
  assert.ok(recon.blocks[0]!.reviewCategories.includes('alignment'));
  assert.ok(recon.blocks[1]!.reviewCategories.includes('alignment'));
});

test('M2 regression: compileArticleForComposition preserves body sourceBlockId and role across footnotes, endnotes, headers, and footers', async () => {
  const bytes = await buildDocx({
    bodyXml: `
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Başlık</w:t></w:r></w:p>
      <w:p><w:r><w:t>Bu gövde paragrafında yazar imzası olmayan uzun bir metin ve dipnot yer alır</w:t><w:footnoteReference w:id="2"/></w:r></w:p>
      <w:p><w:r><w:t>Sonraki gövde paragrafı ise sonnot bağlantısı taşır</w:t><w:endnoteReference w:id="3"/></w:r></w:p>
    `,
    footnotesXml: `
      <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:footnote w:id="2"><w:p><w:r><w:footnoteRef/><w:t>Dipnot içeriği</w:t></w:r></w:p></w:footnote>
      </w:footnotes>
    `,
    endnotesXml: `
      <w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:endnote w:id="3"><w:p><w:r><w:endnoteRef/><w:t>Sonnot içeriği</w:t></w:r></w:p></w:endnote>
      </w:endnotes>
    `,
    headerXml: '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Üstbilgi metni</w:t></w:r></w:p></w:hdr>',
    footerXml: '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Altbilgi metni</w:t></w:r></w:p></w:ftr>',
  });

  const article = await parseDocxBuffer(bytes, { articleId: 'reg-2', sourceFileId: 'f-reg-2', fileName: 'reg2.docx' });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const { blocks } = compiled.contract;

  // Body segments in parseDocxBuffer: block-1 (headline), block-2 (body), block-3 (footnote), block-4 (body), block-5 (endnote)
  const block1 = blocks.find((b) => b.sourceBlockId === 'block-1');
  const block2 = blocks.find((b) => b.sourceBlockId === 'block-2');
  const block3 = blocks.find((b) => b.sourceBlockId === 'block-3');
  const block4 = blocks.find((b) => b.sourceBlockId === 'block-4');
  const block5 = blocks.find((b) => b.sourceBlockId === 'block-5');

  assert.equal(block1?.role, 'headline');
  assert.equal(block1?.text, 'Başlık');
  assert.equal(block2?.role, 'body');
  assert.equal(block2?.text, 'Bu gövde paragrafında yazar imzası olmayan uzun bir metin ve dipnot yer alır');
  assert.equal(block4?.role, 'body');
  assert.equal(block4?.text, 'Sonraki gövde paragrafı ise sonnot bağlantısı taşır');
  assert.equal(block3?.role, 'footnote');
  assert.equal(block3?.text, 'Dipnot içeriği');
  assert.equal(block5?.role, 'endnote');
  assert.equal(block5?.text, 'Sonnot içeriği');

  const headerFooterBlocks = blocks.filter((b) => b.text === 'Üstbilgi metni' || b.text === 'Altbilgi metni');
  assert.equal(headerFooterBlocks.length, 2);
  assert.ok(headerFooterBlocks.every((b) => b.role === 'unsupported' && b.sourceBlockId.startsWith('docx:block:')));
  assert.equal(compiled.reconciliation.unexplainedBlockCount, 0);
});

test('M2 regression: empty run with explicit-off toggle (w:b w:val="0") is metadata spacer without paragraph_alignment', async () => {
  assert.equal(isMetadataOnlySpacerConstruct('run-formatting-explicit-off-toggle:bold'), true);

  const bytes = await buildDocx({
    bodyXml: `
      <w:p><w:r><w:rPr><w:b w:val="0"/></w:rPr></w:r></w:p>
      <w:p><w:r><w:t>Asıl metin paragrafı.</w:t></w:r></w:p>
    `,
  });

  const article = await parseDocxBuffer(bytes, { articleId: 'reg-3', sourceFileId: 'f-reg-3', fileName: 'reg3.docx' });
  const compiled = await compileDocxFidelity(bytes, { articleId: 'reg-3', sourceFileId: 'f-reg-3' });
  assert.equal(isMetadataOnlySpacerBlock(compiled.ir.blocks[0]!), true);

  const readiness = await inspectInboxManuscript('f-reg-3', article.sourceSha256, article, bytes);
  assert.ok(!readiness.issues.some((i) => i.code === 'paragraph_alignment'));
  assert.deepEqual(readiness.issues.find((i) => i.code === 'blank_paragraph')?.firstSourcePositions, [1]);
  assert.equal(readiness.reconciliation?.unexplainedBlockCount, 0);
});
