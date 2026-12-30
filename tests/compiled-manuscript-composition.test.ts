import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import type { Express } from 'express';
import {
  CompiledManuscriptCompositionContractSchema,
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
} from '../packages/contracts/src/index.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  computeDocxLossReportDigest,
  isPermittedNonBlockingWordProperty,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import {
  composeOverflowSafeV1,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { createAppServer } from '../server.ts';

const PAIRING_SECRET = '11'.repeat(32);
const APPROVAL_KEY = '22'.repeat(32);

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, localApiToken: String(app.locals.localApiToken) };
}

async function buildCustomDocx(bodyXml: string, extraFiles: Record<string, string | Buffer> = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${extraFiles['word/footnotes.xml'] ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${bodyXml}
  </w:body>
</w:document>`);
  for (const [entryPath, content] of Object.entries(extraFiles)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function buildInlineEmphasisDocx(): Promise<Buffer> {
  return buildCustomDocx(`
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>İstanbul Kültür Dosyası</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Editöryal metinde </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>kalın vurgu</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ve </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italik deyim</w:t></w:r>
      <w:r><w:t> eksiksiz korunur.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:i/></w:rPr><w:t>İkinci gövde paragrafı tamamen italiktir.</w:t></w:r>
    </w:p>
  `);
}

test('existing-story-v1 compiles DOCX IR, signs off loss report, preserves inline characterRuns through QC, and records audit metadata', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-compiled-ir-existing-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Compiled IR Test', publicationTitle: 'Dergi' });
  const sourceIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const sourceDocx = await buildInlineEmphasisDocx();

  const idml = await repository.ingestBuffer(project.projectId, 'issue.idml', sourceIdml, false);
  const docx = await repository.ingestBuffer(project.projectId, 'emphasis.docx', sourceDocx, false);
  assert.ok(idml.idmlReport);
  assert.ok(docx.article);
  const targetStoryId = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!.storyId;

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: [{
      articleId: docx.article.articleId,
      position: 1,
      sectionLabel: 'Kültür',
      archetypeCandidates: ['synthetic'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: idml.file.fileId,
      targetStoryId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(root, 'jobs'));
  const approvalStore = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  const claimJournal = new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
  });
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    dataRoot,
    executionAuthorityRoot: path.join(root, 'authority'),
    pairingSecret: PAIRING_SECRET,
    approvalHmacKey: APPROVAL_KEY,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((err) => err ? reject(err) : resolve())));

  // 1. Operator fetches compiled manuscript contract & deterministic loss-accounting report digest
  const compileRes = await fetch(
    `${target.baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/articles/${encodeURIComponent(docx.article.articleId)}/compiled-manuscript`,
    { headers: { Origin: target.baseUrl, 'X-FolioWeave-Local-Token': target.localApiToken } },
  );
  assert.equal(compileRes.status, 200, await compileRes.clone().text());
  const compileBody = await compileRes.json() as {
    contract: unknown;
    lossReport: { overallDisposition: string; findings: unknown[] };
    lossReportDigest: string;
  };
  const contract = CompiledManuscriptCompositionContractSchema.parse(compileBody.contract);
  assert.equal(compileBody.lossReport.overallDisposition, 'supported');
  assert.equal(compileBody.lossReport.findings.length, 0);
  assert.match(compileBody.lossReportDigest, /^[0-9a-f]{64}$/);
  assert.equal(contract.blocks.length, 3);
  assert.equal(contract.blocks[1]!.runs.length, 5);

  const emphasisStyleMappings = {
    bold: 'CharacterStyle/Konusmaci_Kalin',
    italic: 'CharacterStyle/Vurgu_Italik',
  };
  const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
    role,
    paragraphStyleId: role === 'headline' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
  }));
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId,
      lossReportDigest: compileBody.lossReportDigest,
      roleStyleMappings,
      emphasisStyleMappings,
      compiledManuscript: contract,
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'compiled-ir-existing-story-001',
  };
  const signedRequest = {
    ...unsignedRequest,
    proposalDigest: await digestIssueCompositionProposal(unsignedRequest),
  };

  // 2. Compose through existing-story-v1 HTTP API
  const composeRes = await fetch(
    `${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`,
    {
      method: 'POST',
      headers: { Origin: target.baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': target.localApiToken },
      body: JSON.stringify(signedRequest),
    },
  );
  assert.equal(composeRes.status, 201, await composeRes.clone().text());
  const composeBody = await composeRes.json() as {
    composition: {
      derivativeArtifactId: string;
      qcArtifactId: string;
      compositionMetadata?: {
        compiledIrSchemaVersion: string;
        capabilities: typeof DEFAULT_COMPOSITION_CAPABILITY_FLAGS;
        articleLossReportDigests: Array<{ articleId: string; lossReportDigest: string; irRepresentationSha256: string }>;
      };
    };
    job: {
      compositionMetadata?: {
        compiledIrSchemaVersion: string;
        capabilities: typeof DEFAULT_COMPOSITION_CAPABILITY_FLAGS;
        articleLossReportDigests: Array<{ articleId: string; lossReportDigest: string; irRepresentationSha256: string }>;
      };
    };
    nativeLayoutVerified: boolean;
  };
  assert.equal(composeBody.nativeLayoutVerified, false);

  // 3. Verify job metadata, composition record, and QC audit report all record IR version, capabilities, and loss-report digest
  for (const meta of [composeBody.job.compositionMetadata, composeBody.composition.compositionMetadata]) {
    assert.ok(meta);
    assert.equal(meta.compiledIrSchemaVersion, SCHEMA_VERSION);
    assert.deepEqual(meta.capabilities, DEFAULT_COMPOSITION_CAPABILITY_FLAGS);
    assert.equal(meta.articleLossReportDigests.length, 1);
    assert.equal(meta.articleLossReportDigests[0]!.lossReportDigest, compileBody.lossReportDigest);
    assert.equal(meta.articleLossReportDigests[0]!.irRepresentationSha256, contract.irMetadata.representationSha256);
  }
  const qcBytes = await artifactStore.read(composeBody.composition.qcArtifactId);
  const qcJson = JSON.parse(qcBytes.toString('utf8')) as Record<string, unknown>;
  assert.equal(qcJson.compiledIrSchemaVersion, SCHEMA_VERSION);
  assert.deepEqual(qcJson.capabilities, DEFAULT_COMPOSITION_CAPABILITY_FLAGS);
  assert.deepEqual(qcJson.articleLossReportDigests, composeBody.job.compositionMetadata!.articleLossReportDigests);
  assert.equal(qcJson.nativeLayoutVerified, false);

  // 4. Verify output IDML Story XML preserves exact per-run characterRuns via validateIssueCompositionOutput
  const derivativeBytes = await artifactStore.read(composeBody.composition.derivativeArtifactId);
  const expectedParagraphs = [
    {
      text: 'İstanbul Kültür Dosyası',
      paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      characterRuns: [{ text: 'İstanbul Kültür Dosyası' }],
    },
    {
      text: 'Editöryal metinde kalın vurgu ve italik deyim eksiksiz korunur.',
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      characterRuns: [
        { text: 'Editöryal metinde ' },
        { text: 'kalın vurgu', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
        { text: ' ve ' },
        { text: 'italik deyim', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
        { text: ' eksiksiz korunur.' },
      ],
    },
    {
      text: 'İkinci gövde paragrafı tamamen italiktir.',
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      characterStyleId: 'CharacterStyle/Vurgu_Italik',
      characterRuns: [
        { text: 'İkinci gövde paragrafı tamamen italiktir.', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
      ],
    },
  ];
  const qc = await validateIssueCompositionOutput(sourceIdml, derivativeBytes, [{
    storyId: targetStoryId,
    paragraphs: expectedParagraphs,
  }]);
  assert.equal(qc.status, 'passed');

  // 5. Verify immutable source bytes
  assert.deepEqual(repository.getFileBuffer(idml.file.fileId), sourceIdml);
  assert.deepEqual(repository.getFileBuffer(docx.file.fileId), sourceDocx);
});

test('overflow-safe-v1 consumes compiled DOCX IR runs and passes per-run output QC and validateIssueCompositionOutput', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-compiled-ir-overflow-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Overflow Runs', publicationTitle: 'Dergi' });
  const sourceIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceDocx = await buildInlineEmphasisDocx();

  const idml = await repository.ingestBuffer(project.projectId, 'base.idml', sourceIdml, false);
  const docx = await repository.ingestBuffer(project.projectId, 'emphasis.docx', sourceDocx, false);
  assert.ok(idml.idmlReport);
  assert.ok(docx.article);
  const targetStory = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;

  const compiled = await compileDocxFidelity(sourceDocx, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
  const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
    role,
    paragraphStyleId: role === 'headline' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
  }));
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    planId: 'plan-overflow-1',
    planVersion: 2,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: targetStory.storyId,
      lossReportDigest,
      roleStyleMappings,
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Konusmaci_Kalin',
        italic: 'CharacterStyle/Vurgu_Italik',
      },
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'compiled-ir-overflow-001',
  };
  const request = {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  } as IssueCompositionRequest;

  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes: sourceIdml,
    article: docx.article,
    sourceDocxBytes: sourceDocx,
  });
  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.equal(result.structuralValidationReport.nativeLayoutVerified, false);

  const outZip = await JSZip.loadAsync(result.buffer);
  const storyXml = await outZip.file(targetStory.filePath)!.async('string');
  const extracted = extractStoryParagraphsFromXml(storyXml);
  assert.equal(extracted.length, 3);
  assert.deepEqual(extracted[1]!.characterRuns, [
    { text: 'Editöryal metinde ' },
    { text: 'kalın vurgu', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: ' ve ' },
    { text: 'italik deyim', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ' eksiksiz korunur.' },
  ]);
  assert.equal(extracted[2]!.text, 'İkinci gövde paragrafı tamamen italiktir.');
  assert.equal(extracted[2]!.characterStyleId, 'CharacterStyle/Vurgu_Italik');
});

test('compiled IR pipeline fails closed with deterministic refusal codes for missing/mismatched digests and disabled capabilities', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-compiled-ir-refusals-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Refusal Tests', publicationTitle: 'Dergi' });

  async function ingestAndPrepare(name: string, docxBytes: Buffer) {
    const ingested = await repository.ingestBuffer(project.projectId, name, docxBytes, false);
    assert.ok(ingested.article);
    const compiled = await compileDocxFidelity(docxBytes, {
      articleId: ingested.article.articleId,
      sourceFileId: ingested.file.fileId,
      fileName: 'composition-source.docx',
    });
    const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
    const requested = {
      articleId: ingested.article.articleId,
      docxFileId: ingested.file.fileId,
      docxSha256: ingested.file.sha256,
      targetStoryId: 'u320',
      lossReportDigest,
      roleStyleMappings: [...new Set(ingested.article.segments.map((s) => s.role))].map((role) => ({
        role,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      })),
      blocks: ingested.article.segments.map((s, orderIndex) => ({
        sourceBlockId: s.sourceBlockId,
        orderIndex,
        role: s.role,
        preservationStatus: s.preservationStatus,
      })),
    };
    return { article: ingested.article, docxBytes, requested };
  }

  // 1. Missing and mismatched loss-accounting sign-off digest
  const inlineDocx = await buildInlineEmphasisDocx();
  const inline = await ingestAndPrepare('inline.docx', inlineDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: inline.article,
      sourceDocxBytes: inline.docxBytes,
      requested: { ...inline.requested, lossReportDigest: undefined },
    }),
    /COMPOSITION_LOSS_REPORT_DIGEST_REQUIRED/,
  );
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: inline.article,
      sourceDocxBytes: inline.docxBytes,
      requested: { ...inline.requested, lossReportDigest: '0'.repeat(64) },
    }),
    /COMPOSITION_LOSS_REPORT_DIGEST_MISMATCH/,
  );

  // 2. Partial inline runs rejected when inlineRuns capability is disabled or emphasisStyleMappings is missing
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: inline.article,
      sourceDocxBytes: inline.docxBytes,
      requested: inline.requested,
      capabilities: { ...DEFAULT_COMPOSITION_CAPABILITY_FLAGS, inlineRuns: false },
    }),
    /COMPOSITION_CAPABILITY_DISABLED:inlineRuns/,
  );
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: inline.article,
      sourceDocxBytes: inline.docxBytes,
      requested: inline.requested,
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/,
  );

  // 3. Attempting to enable unimplemented capability flags fails closed
  for (const flag of ['tables', 'notes', 'media', 'hyperlinks'] as const) {
    await assert.rejects(
      validateAndResolveCompiledArticle({
        article: inline.article,
        sourceDocxBytes: inline.docxBytes,
        requested: inline.requested,
        capabilities: { ...DEFAULT_COMPOSITION_CAPABILITY_FLAGS, [flag]: true },
      }),
      new RegExp(`COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:${flag}`),
    );
  }

  // 4. Tables fail closed under disabled tables flag
  const tableDocx = await buildCustomDocx(`
    <w:p><w:r><w:t>Tablo öncesi</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hücre 1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  `);
  const table = await ingestAndPrepare('table.docx', tableDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({ article: table.article, sourceDocxBytes: table.docxBytes, requested: table.requested }),
    /COMPOSITION_CAPABILITY_DISABLED:tables/,
  );

  // 5. Footnotes fail closed under disabled notes flag
  const noteDocx = await buildCustomDocx(
    `<w:p><w:r><w:t>Dipnotlu metin</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
    {
      'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Dipnot açıklaması</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    },
  );
  const note = await ingestAndPrepare('note.docx', noteDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({ article: note.article, sourceDocxBytes: note.docxBytes, requested: note.requested }),
    /COMPOSITION_CAPABILITY_DISABLED:notes/,
  );

  // 6. Hyperlinks fail closed under disabled hyperlinks flag
  const hyperlinkDocx = await buildCustomDocx(
    `<w:p><w:hyperlink r:id="rId2"><w:r><w:t>FolioWeave</w:t></w:r></w:hyperlink></w:p>`,
    {
      'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
</Relationships>`,
    },
  );
  const link = await ingestAndPrepare('link.docx', hyperlinkDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({ article: link.article, sourceDocxBytes: link.docxBytes, requested: link.requested }),
    /COMPOSITION_CAPABILITY_DISABLED:hyperlinks/,
  );

  // 7. Embedded media fails closed under disabled media flag
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const mediaDocx = await buildCustomDocx(
    `<w:p><w:r><w:t>Görsel</w:t></w:r><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    {
      'word/media/image1.png': tinyPng,
      'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`,
    },
  );
  const media = await ingestAndPrepare('media.docx', mediaDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({ article: media.article, sourceDocxBytes: media.docxBytes, requested: media.requested }),
    /COMPOSITION_CAPABILITY_DISABLED:media/,
  );

  // 8. Tracked revisions fail closed
  const revisionDocx = await buildCustomDocx(
    `<w:p><w:r><w:t>Metin </w:t></w:r><w:ins w:id="1" w:author="Editor" w:date="2026-01-01T00:00:00Z"><w:r><w:t>eklenen</w:t></w:r></w:ins></w:p>`,
  );
  const revision = await ingestAndPrepare('revision.docx', revisionDocx);
  await assert.rejects(
    validateAndResolveCompiledArticle({ article: revision.article, sourceDocxBytes: revision.docxBytes, requested: revision.requested }),
    /COMPOSITION_TRACKED_REVISIONS_UNSUPPORTED/,
  );

  // 9. Source bytes remain unchanged after all compilation attempts
  assert.equal(crypto.createHash('sha256').update(inlineDocx).digest('hex'), inline.article.sourceSha256);
});

test('R66: same-role same-source-style blocks differing in direct whole-paragraph bold vs plain preserve per-block formatting and fail closed on ambiguous multi-emphasis', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-r66-mixed-bold-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'R66 Mixed Bold', publicationTitle: 'FolioWeave' });

  const sourceIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const idml = await repository.ingestBuffer(project.projectId, 'r66-issue.idml', sourceIdml, false);
  assert.ok(idml.idmlReport);
  const targetStory = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;

  // Opening headline + two body blocks sharing the exact same semantic role ('body') and
  // source paragraph style ('Normal'): Block 1 is direct whole-paragraph bold; Block 2 is plain.
  const mixedBoldPlainDocx = await buildCustomDocx(`
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>R66 Test Başlığı</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Tamamen kalın gövde paragrafı olarak yazılan uzun editöryal cümle.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Aynı kaynak stilde düz gövde paragrafı olarak yazılan ikinci cümle.</w:t></w:r>
    </w:p>
  `);
  const docx = await repository.ingestBuffer(project.projectId, 'r66-bold-plain.docx', mixedBoldPlainDocx, false);
  assert.ok(docx.article);

  assert.equal(docx.article.segments.length, 3);
  assert.equal(docx.article.segments[0]!.role, 'headline');
  assert.equal(docx.article.segments[1]!.role, 'body');
  assert.equal(docx.article.segments[2]!.role, 'body');
  assert.equal(docx.article.segments[1]!.styleName, docx.article.segments[2]!.styleName);

  const compiled = await compileDocxFidelity(mixedBoldPlainDocx, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);

  // Single roleStyleMapping for body with characterStyleId (as emitted by style-group composer UI):
  // MUST apply CharacterStyle/Konusmaci_Kalin ONLY to the direct-bold block, NOT to the plain block.
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    planId: 'plan-r66-1',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: targetStory.storyId,
      lossReportDigest,
      roleStyleMappings: [
        {
          role: 'headline' as const,
          paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        },
        {
          role: 'body' as const,
          paragraphStyleId: 'ParagraphStyle/Govde_Metin',
          characterStyleId: 'CharacterStyle/Konusmaci_Kalin',
        },
      ],
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'r66-mixed-bold-plain-001',
  };
  const request = {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  } as IssueCompositionRequest;

  // 1. Compiled-IR resolution preserves per-block formatting distinction, stable sourceBlockId, and order
  const resolved = await validateAndResolveCompiledArticle({
    article: docx.article,
    sourceDocxBytes: mixedBoldPlainDocx,
    requested: request.articles[0]!,
    capabilities: request.capabilities,
  });
  assert.deepEqual(
    resolved.contract.blocks.map((b) => ({ id: b.sourceBlockId, order: b.orderIndex, role: b.role })),
    [
      { id: docx.article.segments[0]!.sourceBlockId, order: 0, role: 'headline' },
      { id: docx.article.segments[1]!.sourceBlockId, order: 1, role: 'body' },
      { id: docx.article.segments[2]!.sourceBlockId, order: 2, role: 'body' },
    ],
  );
  assert.equal(resolved.paragraphs.length, 3);
  assert.equal(resolved.paragraphs[1]!.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.equal(resolved.paragraphs[1]!.characterStyleId, 'CharacterStyle/Konusmaci_Kalin');
  assert.deepEqual(resolved.paragraphs[1]!.characterRuns, [
    {
      text: 'Tamamen kalın gövde paragrafı olarak yazılan uzun editöryal cümle.',
      characterStyleId: 'CharacterStyle/Konusmaci_Kalin',
    },
  ]);
  assert.equal(resolved.paragraphs[2]!.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.equal(resolved.paragraphs[2]!.characterStyleId, undefined);
  assert.deepEqual(resolved.paragraphs[2]!.characterRuns, [
    { text: 'Aynı kaynak stilde düz gövde paragrafı olarak yazılan ikinci cümle.' },
  ]);

  // 2. End-to-end overflow-safe-v1 preserves per-block distinction, #169 byte-hash/projection, and #153 QC
  const overflowResult = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes: sourceIdml,
    article: docx.article,
    sourceDocxBytes: mixedBoldPlainDocx,
  });
  assert.equal(overflowResult.structuralValidationReport.status, 'passed');
  assert.equal(overflowResult.structuralValidationReport.nativeLayoutVerified, false);

  const outZip = await JSZip.loadAsync(overflowResult.buffer);
  const storyXml = await outZip.file(targetStory.filePath)!.async('string');
  const extracted = extractStoryParagraphsFromXml(storyXml);
  assert.equal(extracted.length, 3);
  assert.equal(extracted[1]!.text, 'Tamamen kalın gövde paragrafı olarak yazılan uzun editöryal cümle.');
  assert.equal(extracted[1]!.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.equal(extracted[1]!.characterStyleId, 'CharacterStyle/Konusmaci_Kalin');
  assert.equal(extracted[2]!.text, 'Aynı kaynak stilde düz gövde paragrafı olarak yazılan ikinci cümle.');
  assert.equal(extracted[2]!.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.equal(extracted[2]!.characterStyleId, undefined);
  assert.equal(crypto.createHash('sha256').update(mixedBoldPlainDocx).digest('hex'), docx.article.sourceSha256);

  // 3. Conflicting direct emphases (bold + italic) in same (role, sourceStyleName) without emphasisStyleMappings fail closed
  const mixedBoldItalicDocx = await buildCustomDocx(`
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>R66 Çakışan Vurgu Başlığı</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Kalın gövde paragrafı olarak yazılan uzun cümle.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>İtalik gövde paragrafı olarak yazılan uzun cümle.</w:t></w:r>
    </w:p>
  `);
  const biDocx = await repository.ingestBuffer(project.projectId, 'r66-bold-italic.docx', mixedBoldItalicDocx, false);
  assert.ok(biDocx.article);
  assert.equal(biDocx.article.segments[1]!.role, 'body');
  assert.equal(biDocx.article.segments[2]!.role, 'body');
  const biCompiled = await compileDocxFidelity(mixedBoldItalicDocx, {
    articleId: biDocx.article.articleId,
    sourceFileId: biDocx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const biLossDigest = computeDocxLossReportDigest(biCompiled.lossReport);
  const biRequestedBase: IssueCompositionRequest['articles'][number] = {
    articleId: biDocx.article.articleId,
    docxFileId: biDocx.file.fileId,
    docxSha256: biDocx.file.sha256,
    targetStoryId: targetStory.storyId,
    lossReportDigest: biLossDigest,
    roleStyleMappings: [
      {
        role: 'headline',
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      },
      {
        role: 'body',
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        characterStyleId: 'CharacterStyle/Konusmaci_Kalin',
      },
    ],
    blocks: biDocx.article.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex,
      role: segment.role,
      preservationStatus: segment.preservationStatus,
    })),
  };
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: biDocx.article,
      sourceDocxBytes: mixedBoldItalicDocx,
      requested: biRequestedBase,
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS/,
  );

  // Explicit emphasisStyleMappings resolves both bold and italic cleanly without ambiguity
  const biResolved = await validateAndResolveCompiledArticle({
    article: biDocx.article,
    sourceDocxBytes: mixedBoldItalicDocx,
    requested: {
      ...biRequestedBase,
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Konusmaci_Kalin',
        italic: 'CharacterStyle/Vurgu_Italik',
      },
    },
  });
  assert.equal(biResolved.paragraphs[1]!.characterStyleId, 'CharacterStyle/Konusmaci_Kalin');
  assert.equal(biResolved.paragraphs[2]!.characterStyleId, 'CharacterStyle/Vurgu_Italik');
});

test('standard Word/Google Docs/LibreOffice DOCX properties pass existing-story-v1 and overflow-safe-v1 with strict ledger preserved and provenance warnings persisted', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-word-props-gate-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Word Props Gate', publicationTitle: 'Dergi' });
  const sourceIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');

  const standardWordDocx = await buildCustomDocx(`
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Title"/>
        <w:spacing w:before="240" w:after="120" w:line="276" w:lineRule="auto"/>
        <w:jc w:val="center"/>
        <w:keepNext/>
        <w:keepLines/>
        <w:widowControl/>
        <w:pageBreakBefore w:val="0"/>
        <w:contextualSpacing/>
        <w:rPr>
          <w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/>
          <w:sz w:val="32"/>
          <w:lang w:val="tr-TR"/>
        </w:rPr>
      </w:pPr>
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/>
          <w:sz w:val="32"/>
          <w:szCs w:val="32"/>
          <w:color w:val="1A1A1A"/>
          <w:lang w:val="tr-TR"/>
        </w:rPr>
        <w:t>İstanbul Kültür ve Tipografi Dosyası</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Normal"/>
        <w:spacing w:after="160"/>
        <w:jc w:val="both"/>
        <w:ind w:firstLine="360"/>
        <w:bidi w:val="0"/>
        <w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>
      </w:pPr>
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
          <w:sz w:val="22"/>
          <w:szCs w:val="22"/>
          <w:color w:val="000000"/>
          <w:kern w:val="2"/>
          <w:noProof/>
          <w:rtl w:val="0"/>
          <w:cs/>
          <w:spacing w:val="10"/>
          <w:w w:val="100"/>
          <w:position w:val="0"/>
          <w:lang w:val="tr-TR"/>
        </w:rPr>
        <w:t>Standart Word, Google Docs ve LibreOffice çıktıları eksiksiz dizilir.</w:t>
      </w:r>
    </w:p>
  `);

  const idml = await repository.ingestBuffer(project.projectId, 'issue.idml', sourceIdml, false);
  const docx = await repository.ingestBuffer(project.projectId, 'word-export.docx', standardWordDocx, false);
  assert.ok(idml.idmlReport);
  assert.ok(docx.article);
  const targetStory = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: [{
      articleId: docx.article.articleId,
      position: 1,
      sectionLabel: 'Kültür',
      archetypeCandidates: ['synthetic'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: idml.file.fileId,
      targetStoryId: targetStory.storyId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(root, 'jobs'));
  const approvalStore = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  const claimJournal = new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
  });
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    dataRoot,
    executionAuthorityRoot: path.join(root, 'authority'),
    pairingSecret: PAIRING_SECRET,
    approvalHmacKey: APPROVAL_KEY,
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((err) => err ? reject(err) : resolve())));

  // 1. Raw ledger and loss report remain strictly exhaustive (overallDisposition === 'review-required')
  const compiled = await compileDocxFidelity(standardWordDocx, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  assert.equal(compiled.lossReport.overallDisposition, 'review-required');
  const expectedConstructs = [
    'paragraph-property:w:bidi',
    'paragraph-property:w:contextualSpacing',
    'paragraph-property:w:ind',
    'paragraph-property:w:jc',
    'paragraph-property:w:keepLines',
    'paragraph-property:w:keepNext',
    'paragraph-property:w:pageBreakBefore',
    'paragraph-property:w:rPr',
    'paragraph-property:w:spacing',
    'paragraph-property:w:tabs',
    'paragraph-property:w:widowControl',
    'run-property:w:color',
    'run-property:w:cs',
    'run-property:w:kern',
    'run-property:w:lang',
    'run-property:w:noProof',
    'run-property:w:position',
    'run-property:w:rFonts',
    'run-property:w:rtl',
    'run-property:w:spacing',
    'run-property:w:sz',
    'run-property:w:szCs',
    'run-property:w:w',
  ];
  const rawFindingConstructs = new Set(compiled.lossReport.findings.map((f) => f.construct));
  for (const construct of expectedConstructs) {
    assert.ok(rawFindingConstructs.has(construct), `Raw lossReport must retain ${construct}`);
  }

  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
  const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
    role,
    paragraphStyleId: role === 'headline' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
  }));
  const unsignedRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [{
      articleId: docx.article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: targetStory.storyId,
      lossReportDigest,
      roleStyleMappings,
      blocks: docx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'word-props-existing-story-001',
  };
  const signedRequest = {
    ...unsignedRequest,
    proposalDigest: await digestIssueCompositionProposal(unsignedRequest),
  };

  // 2. existing-story-v1 succeeds with HTTP 201 and persists deterministic provenance warnings
  const composeRes = await fetch(
    `${target.baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`,
    {
      method: 'POST',
      headers: { Origin: target.baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': target.localApiToken },
      body: JSON.stringify(signedRequest),
    },
  );
  assert.equal(composeRes.status, 201, await composeRes.clone().text());
  const composeBody = await composeRes.json() as {
    composition: {
      qcArtifactId: string;
      warnings: string[];
    };
  };
  for (const construct of expectedConstructs) {
    assert.ok(
      composeBody.composition.warnings.some((w) =>
        w.includes(`COMPOSITION_WORD_PRESENTATION_OVERRIDDEN:${docx.article!.articleId}:${construct}`),
      ),
      `Persisted composition warnings must include provenance for ${construct}`,
    );
  }
  const qcBytes = await artifactStore.read(composeBody.composition.qcArtifactId);
  const qcJson = JSON.parse(qcBytes.toString('utf8')) as { warnings: string[] };
  for (const construct of expectedConstructs) {
    assert.ok(
      qcJson.warnings.some((w) =>
        w.includes(`COMPOSITION_WORD_PRESENTATION_OVERRIDDEN:${docx.article!.articleId}:${construct}`),
      ),
      `QC report warnings must include provenance for ${construct}`,
    );
  }

  // 3. overflow-safe-v1 also succeeds and returns provenance warnings
  const overflowUnsigned = {
    ...unsignedRequest,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    idempotencyKey: 'word-props-overflow-001',
  };
  const overflowRequest = {
    ...overflowUnsigned,
    proposalDigest: await digestIssueCompositionProposal(overflowUnsigned),
  } as IssueCompositionRequest;
  const overflowResult = await composeOverflowSafeV1({
    request: overflowRequest,
    sourceIdmlBytes: sourceIdml,
    article: docx.article,
    sourceDocxBytes: standardWordDocx,
  });
  assert.equal(overflowResult.structuralValidationReport.status, 'passed');
  for (const construct of expectedConstructs) {
    assert.ok(
      overflowResult.warnings.some((w) =>
        w.includes(`COMPOSITION_WORD_PRESENTATION_OVERRIDDEN:${docx.article!.articleId}:${construct}`),
      ),
      `overflow-safe-v1 warnings must include provenance for ${construct}`,
    );
  }
});

test('mixed-run paragraph-default emphasis (<w:pPr><w:rPr>) inherits bold/italic onto plain sibling runs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-ppr-rpr-mixed-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Mixed Default Emphasis', publicationTitle: 'Dergi' });
  const sourceIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const idml = await repository.ingestBuffer(project.projectId, 'base.idml', sourceIdml, false);
  assert.ok(idml.idmlReport);
  const targetStory = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;

  const mixedDefaultDocx = await buildCustomDocx(`
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Paragraf Varsayılan Vurgu</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Normal"/>
        <w:rPr><w:b/><w:lang w:val="tr-TR"/></w:rPr>
      </w:pPr>
      <w:r><w:t xml:space="preserve">Varsayılan kalın metin ve </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italik parça</w:t></w:r>
      <w:r><w:t> birlikte korunur.</w:t></w:r>
    </w:p>
  `);
  const docx = await repository.ingestBuffer(project.projectId, 'mixed-default.docx', mixedDefaultDocx, false);
  assert.ok(docx.article);
  assert.equal(docx.article.segments[1]!.paragraphFormatting?.hasParagraphDefaultBold, true);

  const compiled = await compileDocxFidelity(mixedDefaultDocx, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
  const requestedBase: IssueCompositionRequest['articles'][number] = {
    articleId: docx.article.articleId,
    docxFileId: docx.file.fileId,
    docxSha256: docx.file.sha256,
    targetStoryId: targetStory.storyId,
    lossReportDigest,
    roleStyleMappings: [
      { role: 'headline', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { role: 'body', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    emphasisStyleMappings: {
      bold: 'CharacterStyle/Konusmaci_Kalin',
      italic: 'CharacterStyle/Vurgu_Italik',
    },
    blocks: docx.article.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex,
      role: segment.role,
      preservationStatus: segment.preservationStatus,
    })),
  };

  const resolved = await validateAndResolveCompiledArticle({
    article: docx.article,
    sourceDocxBytes: mixedDefaultDocx,
    requested: requestedBase,
  });
  assert.deepEqual(resolved.paragraphs[1]!.characterRuns, [
    { text: 'Varsayılan kalın metin ve ', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: 'italik parça', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ' birlikte korunur.', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
  ]);
  assert.ok(
    resolved.metadataWarnings.some((w) => w.construct === 'paragraph-property:w:rPr'),
    'Structured metadataWarnings must record paragraph-property:w:rPr',
  );

  // Missing bold emphasis mapping on mixed-run paragraph with paragraph-default bold fails closed
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article: docx.article,
      sourceDocxBytes: mixedDefaultDocx,
      requested: {
        ...requestedBase,
        emphasisStyleMappings: { italic: 'CharacterStyle/Vurgu_Italik' },
      },
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/,
  );

  // End-to-end overflow-safe-v1 preserves mixed-run paragraph-default bold in output Story XML
  const overflowUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    planId: 'plan-mixed-default-1',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [requestedBase],
    idempotencyKey: 'mixed-default-overflow-001',
  };
  const overflowRequest = {
    ...overflowUnsigned,
    proposalDigest: await digestIssueCompositionProposal(overflowUnsigned),
  } as IssueCompositionRequest;
  const overflowResult = await composeOverflowSafeV1({
    request: overflowRequest,
    sourceIdmlBytes: sourceIdml,
    article: docx.article,
    sourceDocxBytes: mixedDefaultDocx,
  });
  const outZip = await JSZip.loadAsync(overflowResult.buffer);
  const storyXml = await outZip.file(targetStory.filePath)!.async('string');
  const extracted = extractStoryParagraphsFromXml(storyXml);
  assert.deepEqual(extracted[1]!.characterRuns, [
    { text: 'Varsayılan kalın metin ve ', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: 'italik parça', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ' birlikte korunur.', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
  ]);
});

test('blocking Word properties and guarded pPr/rPrChange still fail closed with COMPOSITION_DOCX_FIDELITY_UNSUPPORTED', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-blocking-word-props-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Blocking Props', publicationTitle: 'Dergi' });

  const blockingCases: Array<{ name: string; bodyXml: string; expectedRefusal: RegExp }> = [
    {
      name: 'w:numPr',
      bodyXml: `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Liste maddesi</w:t></w:r></w:p>`,
      expectedRefusal: /WORD_EDITORIAL_REVIEW_REQUIRED/,
    },
    {
      name: 'w:framePr',
      bodyXml: `<w:p><w:pPr><w:framePr w:w="2880"/></w:pPr><w:r><w:t>Çerçeve metni</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'w:pPrChange',
      bodyXml: `<w:p><w:pPr><w:pPrChange w:id="1" w:author="Editor" w:date="2026-01-01T00:00:00Z"><w:pPr/></w:pPrChange></w:pPr><w:r><w:t>Değişen paragraf</w:t></w:r></w:p>`,
      expectedRefusal: /WORD_EDITORIAL_REVIEW_REQUIRED/,
    },
    {
      name: 'pPr:rPrChange',
      bodyXml: `<w:p><w:pPr><w:rPr><w:b/><w:rPrChange w:id="2" w:author="Editor" w:date="2026-01-01T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr></w:pPr><w:r><w:t>Gizli değişiklik</w:t></w:r></w:p>`,
      expectedRefusal: /WORD_EDITORIAL_REVIEW_REQUIRED/,
    },
    {
      name: 'w:strike',
      bodyXml: `<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t>Üstü çizili</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'w:dstrike',
      bodyXml: `<w:p><w:r><w:rPr><w:dstrike/></w:rPr><w:t>Çift üstü çizili</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'w:vertAlign',
      bodyXml: `<w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>Üst simge</w:t></w:r></w:p>`,
      expectedRefusal: /WORD_EDITORIAL_REVIEW_REQUIRED/,
    },
    {
      name: 'w:highlight',
      bodyXml: `<w:p><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>Vurgulu</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'w:shd',
      bodyXml: `<w:p><w:r><w:rPr><w:shd w:val="clear" w:fill="FFFF00"/></w:rPr><w:t>Gölgeli</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'w:rPrChange',
      bodyXml: `<w:p><w:r><w:rPr><w:rPrChange w:id="3" w:author="Editor" w:date="2026-01-01T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr><w:t>Revizyonlu koşu</w:t></w:r></w:p>`,
      expectedRefusal: /WORD_EDITORIAL_REVIEW_REQUIRED/,
    },
    {
      name: 'unknown-pPr-tag',
      bodyXml: `<w:p><w:pPr><w:customUnknownPPr/></w:pPr><w:r><w:t>Bilinmeyen paragraf özelliği</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
    {
      name: 'unknown-rPr-tag',
      bodyXml: `<w:p><w:r><w:rPr><w:customUnknownRPr/></w:rPr><w:t>Bilinmeyen koşu özelliği</w:t></w:r></w:p>`,
      expectedRefusal: /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/,
    },
  ];

  // Defense-in-depth unit check: paragraph-property:w:rPr is refused by isPermittedNonBlockingWordProperty when pPr:rPrChange is flagged
  assert.equal(
    isPermittedNonBlockingWordProperty('paragraph-property:w:rPr', 'review-required', {
      article: {
        segments: [
          { unsupportedFormattingFlags: ['pPr:rPrChange'] } as unknown as import('../packages/contracts/src/index.ts').StructuredArticle['segments'][number],
        ],
      },
    }),
    false,
    'paragraph-property:w:rPr must be refused when pPr:rPrChange is present in unsupportedFormattingFlags',
  );

  for (const testCase of blockingCases) {
    const docxBytes = await buildCustomDocx(testCase.bodyXml);
    const ingested = await repository.ingestBuffer(project.projectId, `${testCase.name}.docx`, docxBytes, false);
    assert.ok(ingested.article, `Ingest should succeed for ${testCase.name}`);
    const compiled = await compileDocxFidelity(docxBytes, {
      articleId: ingested.article.articleId,
      sourceFileId: ingested.file.fileId,
      fileName: 'composition-source.docx',
    });
    const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
    await assert.rejects(
      validateAndResolveCompiledArticle({
        article: ingested.article,
        sourceDocxBytes: docxBytes,
        requested: {
          articleId: ingested.article.articleId,
          docxFileId: ingested.file.fileId,
          docxSha256: ingested.file.sha256,
          targetStoryId: 'u320',
          lossReportDigest,
          roleStyleMappings: [...new Set(ingested.article.segments.map((s) => s.role))].map((role) => ({
            role,
            paragraphStyleId: 'ParagraphStyle/Govde_Metin',
          })),
          blocks: ingested.article.segments.map((s, orderIndex) => ({
            sourceBlockId: s.sourceBlockId,
            orderIndex,
            role: s.role,
            preservationStatus: s.preservationStatus,
          })),
        },
      }),
      testCase.expectedRefusal,
      `Blocking construct ${testCase.name} must fail closed with ${testCase.expectedRefusal}`,
    );
  }
});
