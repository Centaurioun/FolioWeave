import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Express } from 'express';
import JSZip from 'jszip';
import {
  SCHEMA_VERSION,
  digestIssueCompositionProposal,
  type IssueCompositionEmphasisStyleMappings,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticIdmlBuffer,
  buildTurkishMultiPageSyntheticPair,
} from '../packages/fixtures/src/index.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../packages/idml-core/src/composer/multi-frame.ts';
import { analyzeStoryFlows, solveOverflowLayout, type EditorialFlowBlock } from '../packages/story-flow/src/index.ts';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  OVERFLOW_SAFE_V1_PROFILE_CONTENT,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const EMPHASIS_MAPPINGS: IssueCompositionEmphasisStyleMappings = {
  bold: 'CharacterStyle/Konusmaci_Kalin',
  italic: 'CharacterStyle/Vurgu_Italik',
  underline: 'CharacterStyle/Alti_Cizili',
  boldItalic: 'CharacterStyle/Kalin_Italik',
};

const tokensByOrigin = new Map<string, string>();
const rawFetch = globalThis.fetch;
function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
  const token = tokensByOrigin.get(url.origin);
  if (!token) return rawFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has('X-FolioWeave-Local-Token')) headers.set('X-FolioWeave-Local-Token', token);
  return rawFetch(input, { ...init, headers });
}

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByOrigin.set(baseUrl, String(app.locals.localApiToken));
  return { server, baseUrl };
}

async function withFullEmphasisCharacterStyles(idmlBuffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(idmlBuffer);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  const injected = stylesXml.replace(
    '</RootCharacterStyleGroup>',
    `    <CharacterStyle Self="CharacterStyle/Alti_Cizili" Name="Alti_Cizili" Underline="true"/>
    <CharacterStyle Self="CharacterStyle/Kalin_Italik" Name="Kalin_Italik" FontStyle="Bold Italic"/>
  </RootCharacterStyleGroup>`,
  );
  zip.file('Resources/Styles.xml', injected);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildDocxFromBodyXml(
  bodyXml: string,
  extraFiles: Record<string, string> = {},
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
${bodyXml}
  </w:body>
</w:document>`);
  for (const [filePath, content] of Object.entries(extraFiles)) {
    zip.file(filePath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function buildPartialEmphasisDocx(): Promise<Buffer> {
  return buildDocxFromBodyXml(`
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Kıyı Belleği ve Yeni Eşikler</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Moderatör: </w:t></w:r>
      <w:r><w:t xml:space="preserve">Kent hafızası </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>yalnızca taşta</w:t></w:r>
      <w:r><w:t xml:space="preserve"> değil, </w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>altı çizili eşiklerde</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ve </w:t></w:r>
      <w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>kalın italik vurguda</w:t></w:r>
      <w:r><w:t> yaşar.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>İkinci gövde paragrafı tamamen italik vurgu taşır.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Üçüncü gövde paragrafı düz metindir.</w:t></w:r>
    </w:p>
  `);
}

async function setupServerFixture(
  t: test.TestContext,
  input: { idmlBytes: Buffer; docxBytes: Buffer; withOverflowProfile?: boolean },
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-run-fidelity-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repository);
  });
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Run Fidelity Synthetic', publicationTitle: 'FolioWeave' });
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', input.idmlBytes, false);
  const docx = await repository.ingestBuffer(project.projectId, 'article.docx', input.docxBytes, false);
  assert.ok(idml.idmlReport);
  assert.ok(docx.article);
  const activeStory = idml.idmlReport.stories.find((story) => story.isActive && story.editSafety === 'safe-editable');
  assert.ok(activeStory);

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    ...(input.withOverflowProfile ? { compositionProfileRef: OVERFLOW_SAFE_V1_PROFILE_REF } : {}),
    articles: [{
      articleId: docx.article.articleId,
      position: 1,
      sectionLabel: 'Feature',
      archetypeCandidates: ['synthetic'],
      estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: idml.file.fileId,
      targetStoryId: activeStory.storyId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts'));
  const jobStore = new NativeJobStore(path.join(root, 'jobs'));
  const approvalStore = new LocalApprovalStore(path.join(root, 'runtime', 'approvals.json'));
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'runtime', 'claims'), {
    approvalStorePath: approvalStore.getStoragePath(),
  });
  const executionAuthorityRoot = path.join(root, 'authority');
  openExecutionAuthority({ dataRoot: executionAuthorityRoot, initialize: true }).close();
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    dataRoot,
    executionAuthorityRoot,
    pairingSecret: 'synthetic-run-fidelity-pairing-secret',
    approvalHmacKey: 'synthetic-run-fidelity-hmac-key-32-bytes',
  });
  const target = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => target.server.close((err) => err ? reject(err) : resolve())));

  const pStyles = new Map(idml.idmlReport.styles.filter((s) => s.kind === 'paragraph').map((s) => [s.name, s.styleId]));
  const roleStyleMappings = [...new Set(docx.article.segments.map((segment) => segment.role))].map((role) => ({
    role,
    paragraphStyleId: pStyles.get(role === 'headline' ? 'Baslik_Ana' : role === 'subtitle' ? 'Spot_Giris' : 'Govde_Metin')!,
  }));
  const compiled = await compileDocxFidelity(input.docxBytes, {
    articleId: docx.article.articleId,
    sourceFileId: docx.file.fileId,
    fileName: 'composition-source.docx',
  });
  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);

  return {
    root,
    repository,
    artifactStore,
    jobStore,
    project,
    idml,
    docx,
    activeStory,
    plan,
    roleStyleMappings,
    lossReportDigest,
    baseUrl: target.baseUrl,
  };
}

test('existing-story-v1 composes partial bold/italic/underline/boldItalic runs and mixed role emphasis and passes QC', async (t) => {
  const idmlBytes = await withFullEmphasisCharacterStyles(await buildSyntheticIdmlBuffer('minimal-valid'));
  const docxBytes = await buildPartialEmphasisDocx();
  const idmlCopy = Buffer.from(idmlBytes);
  const docxCopy = Buffer.from(docxBytes);
  const env = await setupServerFixture(t, { idmlBytes, docxBytes });

  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: env.project.projectId,
    idmlSourceFileId: env.idml.file.fileId,
    idmlSourceSha256: env.idml.file.sha256,
    planId: env.plan.planId,
    planVersion: env.plan.version,
    mode: 'single' as const,
    articles: [{
      articleId: env.docx.article!.articleId,
      docxFileId: env.docx.file.fileId,
      docxSha256: env.docx.file.sha256,
      targetStoryId: env.activeStory.storyId,
      lossReportDigest: env.lossReportDigest,
      roleStyleMappings: env.roleStyleMappings,
      emphasisStyleMappings: EMPHASIS_MAPPINGS,
      blocks: env.docx.article!.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'run-fidelity-existing-story-001',
  };
  const request = { ...unsigned, proposalDigest: await digestIssueCompositionProposal(unsigned) };

  const response = await fetch(`${env.baseUrl}/api/issue-plans/${encodeURIComponent(env.plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: env.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as {
    composition: { classification: string; nativeLayoutVerified: boolean; derivativeSha256: string };
    idmlDownloadUrl: string;
    nativeLayoutVerified: boolean;
  };
  assert.equal(body.composition.classification, 'structurally-composed');
  assert.equal(body.composition.nativeLayoutVerified, false);
  assert.equal(body.nativeLayoutVerified, false);

  const downloaded = await fetch(`${env.baseUrl}${body.idmlDownloadUrl}`);
  assert.equal(downloaded.status, 200);
  const outputBuffer = Buffer.from(await downloaded.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(outputBuffer).digest('hex'), body.composition.derivativeSha256);

  // Independently verify Story XML CharacterStyleRange nodes and validateIssueCompositionOutput.
  const outputZip = await JSZip.loadAsync(outputBuffer);
  const outputStoryXml = await outputZip.file(env.activeStory.filePath)!.async('string');
  const extracted = extractStoryParagraphsFromXml(outputStoryXml);
  assert.equal(extracted.length, 4);
  assert.deepEqual(extracted[1]!.characterRuns, [
    { text: 'Moderatör: ', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: 'Kent hafızası ' },
    { text: 'yalnızca taşta', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ' değil, ' },
    { text: 'altı çizili eşiklerde', characterStyleId: 'CharacterStyle/Alti_Cizili' },
    { text: ' ve ' },
    { text: 'kalın italik vurguda', characterStyleId: 'CharacterStyle/Kalin_Italik' },
    { text: ' yaşar.' },
  ]);
  assert.equal(extracted[2]!.characterStyleId, 'CharacterStyle/Vurgu_Italik');
  assert.equal(extracted[3]!.characterStyleId, undefined);

  const qc = await validateIssueCompositionOutput(idmlBytes, outputBuffer, [{
    storyId: env.activeStory.storyId,
    paragraphs: [
      { text: 'Kıyı Belleği ve Yeni Eşikler', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      {
        text: extracted[1]!.text,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        characterRuns: extracted[1]!.characterRuns,
      },
      {
        text: extracted[2]!.text,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        characterRuns: [{ text: extracted[2]!.text, characterStyleId: 'CharacterStyle/Vurgu_Italik' }],
      },
      { text: extracted[3]!.text, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
  }]);
  assert.equal(qc.status, 'passed');
  assert.equal(qc.nativeLayoutVerified, false);

  // Source bytes remain immutable.
  assert.deepEqual(env.repository.getFileBuffer(env.idml.file.fileId), idmlCopy);
  assert.deepEqual(env.repository.getFileBuffer(env.docx.file.fileId), docxCopy);
});

test('overflow-safe-v1 composes multi-page Turkish manuscript with partial/mixed emphasis across continuation frames', async (t) => {
  const pair = await buildTurkishMultiPageSyntheticPair();
  const idmlBytes = await withFullEmphasisCharacterStyles(pair.baseIdmlBuffer);
  // Inject partial bold, italic, underline, boldItalic runs and an all-italic body paragraph into the multi-page DOCX.
  const docxZip = await JSZip.loadAsync(pair.docxBuffer);
  let docXml = await docxZip.file('word/document.xml')!.async('string');
  const bodyCloseIdx = docXml.lastIndexOf('</w:body>');
  assert.ok(bodyCloseIdx > 0);
  const partialParagraph = `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr>` +
    `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Söyleşi: </w:t></w:r>` +
    `<w:r><w:t xml:space="preserve">Boğaz kıyısında </w:t></w:r>` +
    `<w:r><w:rPr><w:i/></w:rPr><w:t>italik kesit</w:t></w:r>` +
    `<w:r><w:t xml:space="preserve">, </w:t></w:r>` +
    `<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>altı çizili not</w:t></w:r>` +
    `<w:r><w:t xml:space="preserve"> ve </w:t></w:r>` +
    `<w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>kalın italik vurgu</w:t></w:r>` +
    `<w:r><w:t> korunur.</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t>Tamamen italik gövde paragrafı.</w:t></w:r></w:p>`;
  docXml = docXml.slice(0, bodyCloseIdx) + partialParagraph + docXml.slice(bodyCloseIdx);
  docxZip.file('word/document.xml', docXml);
  const docxBytes = await docxZip.generateAsync({ type: 'nodebuffer' });

  const env = await setupServerFixture(t, { idmlBytes, docxBytes, withOverflowProfile: true });
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: env.project.projectId,
    idmlSourceFileId: env.idml.file.fileId,
    idmlSourceSha256: env.idml.file.sha256,
    planId: env.plan.planId,
    planVersion: env.plan.version,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [{
      articleId: env.docx.article!.articleId,
      docxFileId: env.docx.file.fileId,
      docxSha256: env.docx.file.sha256,
      targetStoryId: env.activeStory.storyId,
      lossReportDigest: env.lossReportDigest,
      roleStyleMappings: env.roleStyleMappings,
      emphasisStyleMappings: EMPHASIS_MAPPINGS,
      blocks: env.docx.article!.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'run-fidelity-overflow-safe-001',
  };
  const request = { ...unsigned, proposalDigest: await digestIssueCompositionProposal(unsigned) };

  const response = await fetch(`${env.baseUrl}/api/issue-plans/${encodeURIComponent(env.plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: env.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as {
    composition: {
      classification: string;
      nativeLayoutVerified: boolean;
      producerBinding: { totalPagesUsed: number; totalFramesUsed: number };
    };
    idmlDownloadUrl: string;
  };
  assert.equal(body.composition.classification, 'structurally-composed');
  assert.equal(body.composition.nativeLayoutVerified, false);
  assert.ok(body.composition.producerBinding.totalPagesUsed >= 2);
  assert.ok(body.composition.producerBinding.totalFramesUsed >= 2);

  const downloaded = await fetch(`${env.baseUrl}${body.idmlDownloadUrl}`);
  assert.equal(downloaded.status, 200);
  const outputBuffer = Buffer.from(await downloaded.arrayBuffer());
  const outputReport = await inspectIdmlBuffer(outputBuffer, { fileId: 'overflow-out', fileName: 'overflow-out.idml' });
  const flow = analyzeStoryFlows(outputReport).find((item) => item.storyId === env.activeStory.storyId);
  assert.ok(flow && flow.status === 'verified-structural-chain');
  assert.ok(flow.orderedFrameIds.length >= 2);

  const outputStory = outputReport.stories.find((story) => story.storyId === env.activeStory.storyId)!;
  const outputZip = await JSZip.loadAsync(outputBuffer);
  const extracted = extractStoryParagraphsFromXml(await outputZip.file(outputStory.filePath)!.async('string'));
  const mixedParagraph = extracted.find((p) => p.text.startsWith('Söyleşi: '));
  assert.ok(mixedParagraph);
  assert.deepEqual(mixedParagraph.characterRuns, [
    { text: 'Söyleşi: ', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: 'Boğaz kıyısında ' },
    { text: 'italik kesit', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ', ' },
    { text: 'altı çizili not', characterStyleId: 'CharacterStyle/Alti_Cizili' },
    { text: ' ve ' },
    { text: 'kalın italik vurgu', characterStyleId: 'CharacterStyle/Kalin_Italik' },
    { text: ' korunur.' },
  ]);
  const italicParagraph = extracted.find((p) => p.text === 'Tamamen italik gövde paragrafı.');
  assert.ok(italicParagraph);
  assert.equal(italicParagraph.characterStyleId, 'CharacterStyle/Vurgu_Italik');
});

test('IssueCompositionService rejects unmapped emphasis combinations and invalid IDML character style IDs before job creation', async (t) => {
  const idmlBytes = await withFullEmphasisCharacterStyles(await buildSyntheticIdmlBuffer('minimal-valid'));
  const partialDocx = await buildPartialEmphasisDocx();
  const env = await setupServerFixture(t, { idmlBytes, docxBytes: partialDocx });

  const postWithEmphasis = async (
    idempotencyKey: string,
    emphasisStyleMappings?: IssueCompositionEmphasisStyleMappings,
  ) => {
    const unsigned = {
      schemaVersion: SCHEMA_VERSION,
      projectId: env.project.projectId,
      idmlSourceFileId: env.idml.file.fileId,
      idmlSourceSha256: env.idml.file.sha256,
      planId: env.plan.planId,
      planVersion: env.plan.version,
      mode: 'single' as const,
      articles: [{
        articleId: env.docx.article!.articleId,
        docxFileId: env.docx.file.fileId,
        docxSha256: env.docx.file.sha256,
        targetStoryId: env.activeStory.storyId,
        lossReportDigest: env.lossReportDigest,
        roleStyleMappings: env.roleStyleMappings,
        ...(emphasisStyleMappings !== undefined ? { emphasisStyleMappings } : {}),
        blocks: env.docx.article!.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      }],
      idempotencyKey,
    };
    const request = { ...unsigned, proposalDigest: await digestIssueCompositionProposal(unsigned) };
    return fetch(`${env.baseUrl}/api/issue-plans/${encodeURIComponent(env.plan.planId)}/compose-idml`, {
      method: 'POST',
      headers: { Origin: env.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
  };

  // Missing boldItalic mapping
  const missingEmphasis = await postWithEmphasis('reject-missing-emphasis-001', {
    bold: EMPHASIS_MAPPINGS.bold,
    italic: EMPHASIS_MAPPINGS.italic,
    underline: EMPHASIS_MAPPINGS.underline,
  });
  assert.equal(missingEmphasis.status, 422);
  const missingEmphasisBody = await missingEmphasis.json() as { error: string; refusalCode?: string };
  assert.match(missingEmphasisBody.refusalCode ?? missingEmphasisBody.error, /COMPOSITION_(CHARACTER|EMPHASIS)_STYLE_MAPPING_REQUIRED/);

  // Invalid IDML character style ID
  const invalidStyle = await postWithEmphasis('reject-invalid-style-001', {
    ...EMPHASIS_MAPPINGS,
    bold: 'CharacterStyle/DoesNotExist',
  });
  assert.equal(invalidStyle.status, 422);
  const invalidStyleBody = await invalidStyle.json() as { error: string; refusalCode?: string };
  assert.match(invalidStyleBody.refusalCode ?? invalidStyleBody.error, /COMPOSITION_CHARACTER_STYLE_INVALID/);

  // No jobs or derivative artifacts created
  assert.equal((await env.artifactStore.list()).filter((a) => a.kind === 'derivative').length, 0);
  assert.equal(env.repository.listIssueCompositions(env.project.projectId).length, 0);

  // Unmapped bold+underline combination
  const boldUnderlineDocx = await buildDocxFromBodyXml(`
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">Plain </w:t></w:r>
      <w:r><w:rPr><w:b/><w:u w:val="single"/></w:rPr><w:t>bold-underline</w:t></w:r>
    </w:p>
  `);
  const envCombo = await setupServerFixture(t, { idmlBytes, docxBytes: boldUnderlineDocx });
  const comboUnsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: envCombo.project.projectId,
    idmlSourceFileId: envCombo.idml.file.fileId,
    idmlSourceSha256: envCombo.idml.file.sha256,
    planId: envCombo.plan.planId,
    planVersion: envCombo.plan.version,
    mode: 'single' as const,
    articles: [{
      articleId: envCombo.docx.article!.articleId,
      docxFileId: envCombo.docx.file.fileId,
      docxSha256: envCombo.docx.file.sha256,
      targetStoryId: envCombo.activeStory.storyId,
      lossReportDigest: envCombo.lossReportDigest,
      roleStyleMappings: envCombo.roleStyleMappings,
      emphasisStyleMappings: EMPHASIS_MAPPINGS,
      blocks: envCombo.docx.article!.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'reject-bold-underline-001',
  };
  const comboReq = { ...comboUnsigned, proposalDigest: await digestIssueCompositionProposal(comboUnsigned) };
  const comboRes = await fetch(`${envCombo.baseUrl}/api/issue-plans/${encodeURIComponent(envCombo.plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: envCombo.baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(comboReq),
  });
  assert.equal(comboRes.status, 422);
  const comboBody = await comboRes.json() as { error: string; refusalCode?: string };
  assert.match(comboBody.refusalCode ?? comboBody.error, /COMPOSITION_(CHARACTER|EMPHASIS)_STYLE_MAPPING_REQUIRED/);
  assert.equal((await envCombo.artifactStore.list()).filter((a) => a.kind === 'derivative').length, 0);
});

const unsupportedCases: Array<{ name: string; bodyXml: string; extraFiles?: Record<string, string> }> = [
  {
    name: 'table',
    bodyXml: `<w:p><w:r><w:t>Intro</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
  },
  {
    name: 'footnote',
    bodyXml: `<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
    extraFiles: {
      'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Footnote body</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    },
  },
  {
    name: 'endnote',
    bodyXml: `<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>`,
    extraFiles: {
      'word/endnotes.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="1"><w:p><w:r><w:t>Endnote body</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
    },
  },
  {
    name: 'embedded image',
    bodyXml: `<w:p><w:r><w:t>Caption </w:t></w:r><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="rIdImg1"/></w:drawing></w:r></w:p>`,
  },
  {
    name: 'hyperlink',
    bodyXml: `<w:p><w:r><w:t>Visit </w:t></w:r><w:hyperlink r:id="rIdLink1"><w:r><w:t>site</w:t></w:r></w:hyperlink></w:p>`,
    extraFiles: {
      'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
</Relationships>`,
    },
  },
  {
    name: 'field reference',
    bodyXml: `<w:p><w:fldSimple w:instr="REF _Ref1"><w:r><w:t>Section 1</w:t></w:r></w:fldSimple></w:p>`,
  },
  {
    name: 'unrepresented named character style',
    bodyXml: `<w:p><w:r><w:rPr><w:rStyle w:val="LeadInCaps"/></w:rPr><w:t>Named style run</w:t></w:r></w:p>`,
  },
  {
    name: 'tracked revision',
    bodyXml: `<w:p><w:r><w:t>Keep </w:t></w:r><w:ins w:id="1" w:author="Editor"><w:r><w:t>added</w:t></w:r></w:ins></w:p>`,
  },
];

for (const unsupportedCase of unsupportedCases) {
  test(`fail-closed guard still rejects DOCX containing ${unsupportedCase.name}`, async (t) => {
    const idmlBytes = await withFullEmphasisCharacterStyles(await buildSyntheticIdmlBuffer('minimal-valid'));
    const docxBytes = await buildDocxFromBodyXml(unsupportedCase.bodyXml, unsupportedCase.extraFiles);
    const docxCopy = Buffer.from(docxBytes);
    const env = await setupServerFixture(t, { idmlBytes, docxBytes });
    const pStyles = new Map(env.idml.idmlReport!.styles.filter((s) => s.kind === 'paragraph').map((s) => [s.name, s.styleId]));
    const fallbackStyle = pStyles.get('Govde_Metin')!;

    const unsigned = {
      schemaVersion: SCHEMA_VERSION,
      projectId: env.project.projectId,
      idmlSourceFileId: env.idml.file.fileId,
      idmlSourceSha256: env.idml.file.sha256,
      planId: env.plan.planId,
      planVersion: env.plan.version,
      mode: 'single' as const,
      articles: [{
        articleId: env.docx.article!.articleId,
        docxFileId: env.docx.file.fileId,
        docxSha256: env.docx.file.sha256,
        targetStoryId: env.activeStory.storyId,
        lossReportDigest: env.lossReportDigest,
        roleStyleMappings: [...new Set(env.docx.article!.segments.map((segment) => segment.role))].map((role) => ({
          role,
          paragraphStyleId: fallbackStyle,
        })),
        emphasisStyleMappings: EMPHASIS_MAPPINGS,
        blocks: env.docx.article!.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      }],
      idempotencyKey: `reject-unsupported-${unsupportedCase.name.replace(/\s+/g, '-')}`,
    };
    const request = { ...unsigned, proposalDigest: await digestIssueCompositionProposal(unsigned) };
    const response = await fetch(`${env.baseUrl}/api/issue-plans/${encodeURIComponent(env.plan.planId)}/compose-idml`, {
      method: 'POST',
      headers: { Origin: env.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 422);
    const body = await response.json() as { error: string; refusalCode?: string };
    assert.match(
      body.refusalCode ?? body.error,
      /^COMPOSITION_(CAPABILITY_DISABLED|TRACKED_REVISIONS_UNSUPPORTED|DOCX_FIDELITY_UNSUPPORTED|DOCX_FORMAT_OR_REVISION_UNSUPPORTED|CHARACTER_STYLE_MAPPING_REQUIRED):/,
    );
    assert.equal((await env.artifactStore.list()).filter((a) => a.kind === 'derivative').length, 0);
    assert.deepEqual(env.repository.getFileBuffer(env.docx.file.fileId), docxCopy);
  });
}

test('composeMultiFrameIdmlFromOverflowLayout preserves characterRuns from both options.paragraphs and options.resolveBlockStyle', async () => {
  const idmlBytes = await withFullEmphasisCharacterStyles(await buildSyntheticIdmlBuffer('turkish-multipage-base'));
  const report = await inspectIdmlBuffer(idmlBytes, { fileId: 'mf-base', fileName: 'mf-base.idml' });
  const story = report.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const initialFrame = report.textFrames.find((f) => f.parentStoryId === story.storyId && f.isVisible)!;
  const spread = report.spreads.find((s) => s.spreadId === initialFrame.spreadId)!;
  const page = spread.pages.find((p) => p.pageId === initialFrame.pageId)!;
  const frameWidthPt = Number((initialFrame.bounds!.right - initialFrame.bounds!.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds!.bottom - initialFrame.bounds!.top).toFixed(4));
  const pageWidthPt = Number((page.rawBounds!.right - page.rawBounds!.left).toFixed(4));
  const pageHeightPt = Number((page.rawBounds!.bottom - page.rawBounds!.top).toFixed(4));

  const blocks: EditorialFlowBlock[] = [
    { sourceBlockId: 'b-1', orderIndex: 0, role: 'headline', text: 'Başlık Satırı', styleName: 'Title', headingLevel: 1 },
    { sourceBlockId: 'b-2', orderIndex: 1, role: 'body', text: 'Kalın ve italik vurgu.', styleName: 'Normal', headingLevel: null },
  ];
  const layout = solveOverflowLayout({
    storyId: story.storyId,
    blocks,
    initialFrames: [{
      frameId: initialFrame.frameId,
      pageIndex: 0,
      pageId: initialFrame.pageId!,
      spreadId: initialFrame.spreadId!,
      widthPt: frameWidthPt,
      heightPt: frameHeightPt,
      columnCount: initialFrame.columnCount ?? 1,
      columnGutterPt: 0,
      topPt: initialFrame.bounds!.top,
      leftPt: initialFrame.bounds!.left,
      pageBoundsPt: page.rawBounds!,
    }],
    typography: {
      ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography,
      marginsPt: { ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.marginsPt },
      insetPt: { ...OVERFLOW_SAFE_V1_PROFILE_CONTENT.typography.insetPt },
    },
    existingTotalPageCount: report.counts.pages,
    pageBoundsPt: page.rawBounds!,
    planRevision: 1,
    sourceDocumentSha256: report.sha256,
    policy: {
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 3,
      targetPageBudget: 4,
      templatePageGeometry: { pageWidthPt, pageHeightPt, frameWidthPt, frameHeightPt, columnCount: 1, columnGutterPt: 0 },
    },
  });
  assert.equal(layout.status, 'fit');

  const expectedBodyRuns = [
    { text: 'Kalın', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
    { text: ' ve ' },
    { text: 'italik', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    { text: ' vurgu.' },
  ];

  // Path 1: options.paragraphs
  const viaParagraphs = await composeMultiFrameIdmlFromOverflowLayout(idmlBytes, layout, {
    paragraphs: [
      { text: blocks[0]!.text, paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: blocks[1]!.text, paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterRuns: expectedBodyRuns },
    ],
  });
  const zip1 = await JSZip.loadAsync(viaParagraphs.buffer);
  const extracted1 = extractStoryParagraphsFromXml(await zip1.file(story.filePath)!.async('string'));
  assert.deepEqual(extracted1[1]!.characterRuns, expectedBodyRuns);

  // Path 2: options.resolveBlockStyle
  const viaResolver = await composeMultiFrameIdmlFromOverflowLayout(idmlBytes, layout, {
    resolveBlockStyle: (block) => block.orderIndex === 0
      ? { paragraphStyleId: 'ParagraphStyle/Baslik_Ana' }
      : { paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterRuns: expectedBodyRuns },
  });
  const zip2 = await JSZip.loadAsync(viaResolver.buffer);
  const extracted2 = extractStoryParagraphsFromXml(await zip2.file(story.filePath)!.async('string'));
  assert.deepEqual(extracted2[1]!.characterRuns, expectedBodyRuns);
});
