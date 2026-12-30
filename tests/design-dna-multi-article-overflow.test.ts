import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type ProvenanceRichLayoutArchetype,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlArchiveSession, inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { analyzeStoryFlows, DEFAULT_TURKISH_TYPOGRAPHY_LOCK } from '../packages/story-flow/src/index.ts';
import { createServer as createHttpServer } from 'node:http';
import { createAppServer } from '../server.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import {
  listCompositionProfiles,
  OVERFLOW_SAFE_DNA_V3_PROFILE_ID,
  OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION,
  OVERFLOW_SAFE_V1_PROFILE_REF,
  resolvePublicationCompositionProfile,
} from '../src/server/overflow-composition-profile.ts';
import {
  blockIsBlocked,
  createSignedIssueCompositionRequest,
  extractArticleEmphasisRequirements,
  resolveArticleEmphasisState,
  summarizeArticleStyleGroups,
} from '../src/components/composerModel.ts';

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildWordDocx(
  bodyInnerXml: string,
  extraEntries: Record<string, string> = {},
): Promise<Buffer> {
  const zip = new JSZip();
  const hasEndnotes = Boolean(extraEntries['word/endnotes.xml']);
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${hasEndnotes ? '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' : ''}
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  if (hasEndnotes) {
    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdEndnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>
</Relationships>`,
    );
  }
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyInnerXml}
    <w:sectPr/>
  </w:body>
</w:document>`,
  );
  for (const [entryPath, content] of Object.entries(extraEntries)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function p(text: string, style?: string, extraRunXml = ''): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${escapeXml(style)}"/></w:pPr>` : '';
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>${extraRunXml}</w:p>`;
}

function makeTableXml(rows: string[][]): string {
  const trs = rows
    .map(
      (cells) =>
        `<w:tr>${cells
          .map((cell) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`)
          .join('')}</w:tr>`,
    )
    .join('');
  return `<w:tbl>${trs}</w:tbl>`;
}

function makeEndnotesXml(notes: Array<{ id: string; text: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  ${notes
    .map(
      (note) =>
        `<w:endnote w:id="${escapeXml(note.id)}"><w:p><w:r><w:t xml:space="preserve">${escapeXml(note.text)}</w:t></w:r></w:p></w:endnote>`,
    )
    .join('\n  ')}
</w:endnotes>`;
}

function buildMultiStorySpreadXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="sp_multi_1" ItemTransform="1 0 0 1 0 0">
    <Page Self="pg_multi_1" Name="1" GeometricBounds="0 0 360 400" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="pg_multi_2" Name="2" GeometricBounds="0 0 360 400" ItemTransform="1 0 0 1 400 0"/>
    <TextFrame Self="tf_s1_a" ParentStory="u100" PreviousTextFrame="n" NextTextFrame="tf_s1_b" ItemTransform="1 0 0 1 0 0" Visible="true">
      <Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>
        <PathPointType Anchor="36 36"/><PathPointType Anchor="364 36"/><PathPointType Anchor="364 200"/><PathPointType Anchor="36 200"/>
      </PathPointArray></GeometryPathType></PathGeometry></Properties>
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <TextFrame Self="tf_s1_b" ParentStory="u100" PreviousTextFrame="tf_s1_a" NextTextFrame="n" ItemTransform="1 0 0 1 0 0" Visible="true">
      <Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>
        <PathPointType Anchor="436 36"/><PathPointType Anchor="764 36"/><PathPointType Anchor="764 160"/><PathPointType Anchor="436 160"/>
      </PathPointArray></GeometryPathType></PathGeometry></Properties>
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <TextFrame Self="tf_s2_a" ParentStory="u200" PreviousTextFrame="n" NextTextFrame="n" ItemTransform="1 0 0 1 0 0" Visible="true">
      <Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>
        <PathPointType Anchor="436 180"/><PathPointType Anchor="764 180"/><PathPointType Anchor="764 320"/><PathPointType Anchor="436 320"/>
      </PathPointArray></GeometryPathType></PathGeometry></Properties>
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`;
}

function buildSimpleStoryXml(storyId: string, storyTitle: string, initialText: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${storyId}" StoryTitle="${storyTitle}">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>${initialText}</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;
}

function buildMultiStoryDesignmapXml(hasFonts: boolean, hasGraphic: boolean): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  ${hasFonts ? '<idPkg:Fonts src="Resources/Fonts.xml"/>' : ''}
  ${hasGraphic ? '<idPkg:Graphic src="Resources/Graphic.xml"/>' : ''}
  <idPkg:Spread src="Spreads/Spread_sp_multi_1.xml"/>
  <idPkg:Story src="Stories/Story_u100.xml"/>
  <idPkg:Story src="Stories/Story_u200.xml"/>
</Document>`;
}

const DEFAULT_CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="designmap.xml" media-type="application/vnd.adobe.indesign-idml-package"/>
  </rootfiles>
</container>`;

/**
 * Builds a clean multi-story IDML fixture where:
 * - Story `u100` is a PRE-THREADED 2-frame story across 2 pages (`tf_s1_a` -> `tf_s1_b`)
 * - Story `u200` is a single-frame story on page 2 (`tf_s2_a`)
 */
async function buildMultiStoryPreThreadedIdml(): Promise<Buffer> {
  const baseBuffer = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(baseBuffer);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  const fontsXml = await zip.file('Resources/Fonts.xml')?.async('string');
  const graphicXml = await zip.file('Resources/Graphic.xml')?.async('string');
  const containerXml = (await zip.file('META-INF/container.xml')?.async('string')) ?? DEFAULT_CONTAINER_XML;

  const outZip = new JSZip();
  outZip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  outZip.file('META-INF/container.xml', containerXml);
  outZip.file('Resources/Styles.xml', stylesXml);
  if (fontsXml) outZip.file('Resources/Fonts.xml', fontsXml);
  if (graphicXml) outZip.file('Resources/Graphic.xml', graphicXml);
  outZip.file('Spreads/Spread_sp_multi_1.xml', buildMultiStorySpreadXml());
  outZip.file('Stories/Story_u100.xml', buildSimpleStoryXml('u100', 'Makale 1', 'Başlangıç metni 1'));
  outZip.file('Stories/Story_u200.xml', buildSimpleStoryXml('u200', 'Makale 2', 'Başlangıç metni 2'));
  outZip.file('designmap.xml', buildMultiStoryDesignmapXml(Boolean(fontsXml), Boolean(graphicXml)));

  return outZip.generateAsync({ type: 'nodebuffer' });
}

function makeSampleArchetype(overrides: Partial<ProvenanceRichLayoutArchetype> & { sourceSha256: string }): ProvenanceRichLayoutArchetype {
  return {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: overrides.archetypeId ?? 'arch-verified-1',
    designEraId: 'era-2026',
    label: overrides.label ?? 'İki Sütunlu Kültür Makalesi',
    granularity: 'spread',
    pageCount: 2,
    contentRole: 'essay',
    provenance: {
      issueId: 'issue-1',
      issueFileName: 'dergi.idml',
      sourceSha256: overrides.sourceSha256,
      spreadId: 'sp_multi_1',
      frameIds: ['tf_s1_a'],
      extractedAt: '2026-01-01T00:00:00.000Z',
      reviewLifecycleStatus: 'approved',
      ...overrides.provenance,
    },
    secondaryEvidence: [],
    grid: {
      columnCount: 2,
      gutterWidthPt: 14,
      baselineGridPt: 13.5,
      marginsPt: { top: 48, bottom: 52, inside: 42, outside: 46 },
      ...overrides.grid,
    },
    metrics: {},
    typography: {
      bodyFontFamily: 'Minion Pro',
      bodyPointSizePt: 9.5,
      bodyLeadingPt: 13.5,
      appliedParagraphStyles: ['ParagraphStyle/Govde_Metin'],
      appliedCharacterStyles: [],
      ...overrides.typography,
    },
    slots: [],
    hardConstraints: { minImages: 0, maxImages: 2, supportsTables: true, supportsFootnotes: true },
    softConstraints: { preferredImageOrientation: 'any' },
    adjustableGeometry: false,
    status: 'approved',
  };
}

function createSampleBodyStyles(): IdmlStyleRecord[] {
  return [
    {
      styleId: 'ParagraphStyle/Govde_Metin',
      name: 'Gövde Metin',
      kind: 'paragraph',
      basedOn: null,
      fontFamily: 'Georgia',
      pointSize: 11,
      leading: '15.5',
    },
  ];
}

interface UploadedSegment {
  sourceBlockId: string;
  orderIndex: number;
  role: string;
  preservationStatus: string;
  text: string;
}

interface UploadedArticleInfo {
  file: { fileId: string; sha256: string };
  article: { articleId: string; segments: UploadedSegment[] };
  docxBuffer: Buffer;
}

async function startOverflowTestServer() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-dna-multi-overflow-'));
  const token = 'test-local-api-token-for-dna-v3-overflow-99999';
  const repository = await createLeasedTestProjectRepository(tempDir);
  const app = await createAppServer({ dataRoot: tempDir, projectRepository: repository, localApiToken: token });
  const server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const headers = { 'x-folioweave-local-token': token, origin: baseUrl };
  const cleanup = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
  return { baseUrl, headers, cleanup };
}

async function uploadProjectFile(
  baseUrl: string,
  headers: Record<string, string>,
  projectId: string,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName);
  const res = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
    method: 'POST',
    headers,
    body: form,
  });
  assert.equal(res.status, 201);
  return (await res.json()) as Record<string, unknown>;
}

const LONG_TURKISH_PARA =
  'İstanbul, İzmir ve Şanlıurfa özelinde çağdaş dergi mizanpajı; ğ, ü, ş, ı, İ, ö, ç karakterleri ile "A & B < C > D" dizgi bütünlüğünü taşma korumalı biçimde korur. '.repeat(
    6,
  );

async function buildOverflowArticleFixtures(): Promise<{ article1Docx: Buffer; article2Docx: Buffer }> {
  const article1Body = [
    p('Birinci Makale: Taşma & Tablo Bütünlüğü', 'Heading1'),
    p(`${LONG_TURKISH_PARA} Bu cümle sonnota atıf yapar.`, 'Normal', '<w:r><w:endnoteReference w:id="1"/></w:r>'),
    makeTableXml([
      ['Bölge', 'Ölçüm & Not'],
      ['İstanbul', 'Çift sütun <örnek>'],
      ['İzmir', 'Bağlantılı çerçeve "test"'],
    ]),
    p(LONG_TURKISH_PARA, 'Normal'),
    p(LONG_TURKISH_PARA, 'Normal'),
  ].join('');
  const article1Docx = await buildWordDocx(article1Body, {
    'word/endnotes.xml': makeEndnotesXml([
      { id: '1', text: 'Sonnot 1: Doğrulanmış Türkçe tipografi & mizanpaj kaynağı.' },
    ]),
  });

  const article2Body = [
    p('İkinci Makale: Çoklu Makale Tek Geçişli Dizgi', 'Heading1'),
    p(`İkinci makale gövdesi: ${LONG_TURKISH_PARA}`, 'Normal'),
    p(`Devam paragrafı: ${LONG_TURKISH_PARA}`, 'Normal'),
    p(`Sonuç paragrafı: ${LONG_TURKISH_PARA}`, 'Normal'),
  ].join('');
  const article2Docx = await buildWordDocx(article2Body);
  return { article1Docx, article2Docx };
}

function buildRoleMappingsForSegments(segments: Array<{ role: string }>): Array<{ role: string; paragraphStyleId: string }> {
  const seen = new Set<string>();
  const mappings: Array<{ role: string; paragraphStyleId: string }> = [];
  for (const seg of segments) {
    if (seen.has(seg.role)) continue;
    seen.add(seg.role);
    const isHeading = seg.role === 'headline' || seg.role === 'heading';
    mappings.push({
      role: seg.role,
      paragraphStyleId: isHeading ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
    });
  }
  return mappings;
}

async function buildSignedArticleEntry(
  uploaded: UploadedArticleInfo,
  fileName: string,
  targetStoryId: string,
) {
  const compiled = await compileDocxFidelity(uploaded.docxBuffer, {
    articleId: uploaded.article.articleId,
    sourceFileId: uploaded.file.fileId,
    fileName,
  });
  return {
    articleId: uploaded.article.articleId,
    docxFileId: uploaded.file.fileId,
    docxSha256: uploaded.file.sha256,
    targetStoryId,
    lossReportDigest: computeDocxLossReportDigest(compiled.lossReport),
    roleStyleMappings: buildRoleMappingsForSegments(uploaded.article.segments),
    blocks: uploaded.article.segments.map((seg) => ({
      sourceBlockId: seg.sourceBlockId,
      orderIndex: seg.orderIndex,
      role: seg.role,
      preservationStatus: seg.preservationStatus,
    })),
  };
}

async function setupMultiArticleOverflowProject(baseUrl: string, headers: Record<string, string>) {
  const projRes = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Tasarım DNA Çoklu Makale Testi',
      publicationTitle: 'Kültür ve Tipografi Dergisi',
    }),
  });
  assert.equal(projRes.status, 201);
  const { project } = (await projRes.json()) as { project: { projectId: string } };

  const idmlBuffer = await buildMultiStoryPreThreadedIdml();
  const idmlSourceZip = await JSZip.loadAsync(idmlBuffer);
  const sourceStylesXmlBytes = await idmlSourceZip.file('Resources/Styles.xml')!.async('nodebuffer');
  const idmlUploaded = await uploadProjectFile(
    baseUrl,
    headers,
    project.projectId,
    idmlBuffer,
    'sayi-42.idml',
    'application/octet-stream',
  );
  const idmlFile = idmlUploaded.file as { fileId: string; sha256: string };

  const { article1Docx, article2Docx } = await buildOverflowArticleFixtures();
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const uploaded1 = await uploadProjectFile(baseUrl, headers, project.projectId, article1Docx, 'makale-1.docx', docxMime);
  const uploaded2 = await uploadProjectFile(baseUrl, headers, project.projectId, article2Docx, 'makale-2.docx', docxMime);

  const snapRes = await fetch(`${baseUrl}/api/projects/${project.projectId}`, { headers });
  assert.equal(snapRes.status, 200);
  const snapBody = (await snapRes.json()) as { archetypes: Array<{ archetypeId: string }> };
  const knownArchetypeId = snapBody.archetypes[0]?.archetypeId;
  assert.ok(knownArchetypeId, 'Expected at least one registered archetype in workspace snapshot');

  return {
    projectId: project.projectId,
    idmlFile,
    sourceStylesXmlBytes,
    knownArchetypeId,
    article1: {
      file: uploaded1.file as { fileId: string; sha256: string },
      article: uploaded1.article as { articleId: string; segments: UploadedSegment[] },
      docxBuffer: article1Docx,
    },
    article2: {
      file: uploaded2.file as { fileId: string; sha256: string },
      article: uploaded2.article as { articleId: string; segments: UploadedSegment[] },
      docxBuffer: article2Docx,
    },
  };
}

async function createBoundMultiArticlePlan(params: {
  baseUrl: string;
  headers: Record<string, string>;
  projectId: string;
  idmlFileId: string;
  knownArchetypeId: string;
  article1Id: string;
  article2Id: string;
  profileRef: { profileId: string; profileVersion: number; profileContentSha256: string };
}): Promise<{ planId: string; version: number }> {
  const { baseUrl, headers, projectId, idmlFileId, knownArchetypeId, article1Id, article2Id, profileRef } = params;
  const planRes = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId,
      issueTitle: 'Sayı 42 — Çoklu Makale Taşma',
      issueNumber: '42',
      targetPageBudget: 24,
      compositionProfileRef: profileRef,
      articles: [
        {
          articleId: article1Id,
          position: 1,
          sectionLabel: 'Dosya',
          archetypeCandidates: [knownArchetypeId],
          estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
          bindingStatus: 'confirmed',
          targetIssueFileId: idmlFileId,
          targetStoryId: 'u100',
          locked: false,
          reviewRequired: false,
        },
        {
          articleId: article2Id,
          position: 2,
          sectionLabel: 'Kültür',
          archetypeCandidates: [knownArchetypeId],
          estimatedPages: { min: 1, max: 3, source: 'heuristic-unmeasured' },
          bindingStatus: 'confirmed',
          targetIssueFileId: idmlFileId,
          targetStoryId: 'u200',
          locked: false,
          reviewRequired: false,
        },
      ],
    }),
  });
  assert.equal(planRes.status, 201, `Expected 201, got ${planRes.status}: ${await planRes.clone().text()}`);
  const { plan } = (await planRes.json()) as { plan: { planId: string; version: number } };
  return plan;
}

async function verifyComposedMultiArticleIdml(
  composedBuffer: Buffer,
  sourceStylesXmlBytes: Buffer,
  expectedArticle2SegmentCount: number,
): Promise<void> {
  const composedZip = await JSZip.loadAsync(composedBuffer);
  const outputStylesXmlBytes = await composedZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.ok(outputStylesXmlBytes.equals(sourceStylesXmlBytes), 'Resources/Styles.xml must remain byte-identical');

  const outputSession = await inspectIdmlArchiveSession(composedBuffer, {
    fileId: 'composed-out',
    fileName: 'composed-out.idml',
  });
  const flow2 = analyzeStoryFlows(outputSession.report).find((f) => f.storyId === 'u200');
  assert.equal(flow2?.status, 'verified-structural-chain');

  const reportForTableChainCheck = {
    ...outputSession.report,
    stories: outputSession.report.stories.map((story) =>
      story.storyId === 'u100'
        ? {
            ...story,
            unsupportedConstructs: story.unsupportedConstructs.filter((c) => !/table/i.test(c)),
            editSafety: 'safe-editable' as const,
          }
        : story,
    ),
  };
  const flow1 = analyzeStoryFlows(reportForTableChainCheck).find((f) => f.storyId === 'u100');
  assert.equal(flow1?.status, 'verified-structural-chain');
  assert.ok((flow1?.orderedFrameIds.length ?? 0) >= 3, 'Pre-threaded 2-frame story u100 should preserve initial 2 frames plus continuation');
  assert.ok((flow2?.orderedFrameIds.length ?? 0) >= 2, 'Story u200 should expand onto continuation pages');

  const allFrameIds = [...(flow1?.orderedFrameIds ?? []), ...(flow2?.orderedFrameIds ?? [])];
  assert.equal(new Set(allFrameIds).size, allFrameIds.length, 'Frame IDs across stories must be collision-free');

  const story1XmlOut = await composedZip.file('Stories/Story_u100.xml')!.async('string');
  assert.ok(story1XmlOut.includes('<Table '), 'Story 1 XML must contain IDML <Table>');
  const extracted1 = extractStoryParagraphsFromXml(story1XmlOut);
  const tableParagraph = extracted1.find((para) => para.tableRows && para.tableRows.length === 3);
  assert.ok(tableParagraph, 'Extracted paragraphs must preserve 3-row table structure');
  assert.deepEqual(tableParagraph.tableRows, [
    ['Bölge', 'Ölçüm & Not'],
    ['İstanbul', 'Çift sütun <örnek>'],
    ['İzmir', 'Bağlantılı çerçeve "test"'],
  ]);
  assert.ok(
    extracted1.some((para) => para.text.includes('Sonnot 1: Doğrulanmış Türkçe tipografi & mizanpaj kaynağı.')),
    'Linked endnote text must be preserved in Story 1',
  );

  const story2XmlOut = await composedZip.file('Stories/Story_u200.xml')!.async('string');
  const extracted2 = extractStoryParagraphsFromXml(story2XmlOut);
  assert.equal(extracted2.length, expectedArticle2SegmentCount);
  assert.ok(extracted2[0]!.text.includes('İkinci Makale: Çoklu Makale Tek Geçişli Dizgi'));
}

test('T1: listCompositionProfiles exposes existing-story-v1, overflow-safe-v1, and overflow-safe-dna-v3 honestly', () => {
  const profiles = listCompositionProfiles();
  assert.deepEqual(
    profiles.map((entry) => entry.profileId),
    ['existing-story-v1', 'overflow-safe-v1', OVERFLOW_SAFE_DNA_V3_PROFILE_ID],
  );
  const v3 = profiles.find((entry) => entry.profileId === OVERFLOW_SAFE_DNA_V3_PROFILE_ID)!;
  assert.equal(v3.profileVersion, OVERFLOW_SAFE_DNA_V3_PROFILE_VERSION);
  assert.equal(v3.producer, 'overflow-safe-v1');
  assert.equal(v3.supportsMultiArticle, true);
  assert.equal(v3.supportsOverflowContinuation, true);
  assert.equal(v3.supportsTablesAndEndnotes, true);
  assert.equal(v3.usesDesignDna, true);
  assert.equal(v3.nativeLayoutVerified, false);
  assert.equal(v3.proofLabel, 'approximate-structural-idml');
});

test('T2: resolvePublicationCompositionProfile prioritizes verified approved Design DNA deterministically', () => {
  const sourceHash = sha256('verified-idml-bytes');
  const styles = createSampleBodyStyles();
  const approvedArchetype = makeSampleArchetype({ sourceSha256: sourceHash });
  const input = {
    project: { projectId: 'proj-real', isSampleData: false },
    archetypes: [approvedArchetype],
    verifiedSourceIdmlFiles: [
      { fileId: 'file-1', sha256: sourceHash, isSampleData: false, status: 'parsed' as const, bytesExistAndMatch: true },
    ],
    sourceIdmlStyles: styles,
    targetPageBudget: 48,
  };

  const verified = resolvePublicationCompositionProfile(input);
  assert.equal(verified.provenanceSource, 'design-dna-verified');
  assert.equal(verified.serverSourceBytesVerified, true);
  assert.equal(verified.offlineProvenanceVerified, false);
  assert.equal(verified.nativeLayoutVerified, false);
  assert.equal(verified.proofLabel, 'approximate-structural-idml');
  assert.equal(verified.profileContent.typography.fontSizePt, 9.5);
  assert.equal(verified.profileContent.typography.leadingPt, 13.5);
  assert.equal(verified.profileContent.geometry.columnGutterPt, 14);
  assert.deepEqual(verified.profileContent.typography.marginsPt, { top: 48, right: 46, bottom: 52, left: 42 });
  assert.equal(verified.profileContent.geometry.targetPageBudget, 48);

  const verifiedAgain = resolvePublicationCompositionProfile(input);
  assert.deepEqual(verifiedAgain.profileRef, verified.profileRef);
});

test('T3: resolvePublicationCompositionProfile falls back to IDML styles for unapproved archetypes and fails closed for sample data', () => {
  const sourceHash = sha256('verified-idml-bytes');
  const styles = createSampleBodyStyles();
  const approvedArchetype = makeSampleArchetype({ sourceSha256: sourceHash });
  const unapprovedArchetype = makeSampleArchetype({
    sourceSha256: sourceHash,
    provenance: { ...approvedArchetype.provenance, reviewLifecycleStatus: 'inferred' },
  });

  const idmlFallback = resolvePublicationCompositionProfile({
    project: { projectId: 'proj-real', isSampleData: false },
    archetypes: [unapprovedArchetype],
    verifiedSourceIdmlFiles: [
      { fileId: 'file-1', sha256: sourceHash, isSampleData: false, status: 'parsed', bytesExistAndMatch: true },
    ],
    sourceIdmlStyles: styles,
  });
  assert.equal(idmlFallback.provenanceSource, 'idml-style-fallback');
  assert.equal(idmlFallback.serverSourceBytesVerified, false);
  assert.equal(idmlFallback.profileContent.typography.fontSizePt, 11);
  assert.equal(idmlFallback.profileContent.typography.leadingPt, 15.5);

  const sampleFallback = resolvePublicationCompositionProfile({
    project: { projectId: 'proj-sample', isSampleData: true },
    archetypes: [approvedArchetype],
    verifiedSourceIdmlFiles: [
      { fileId: 'file-1', sha256: sourceHash, isSampleData: false, status: 'parsed', bytesExistAndMatch: true },
    ],
    sourceIdmlStyles: [],
  });
  assert.equal(sampleFallback.provenanceSource, 'default-turkish-lock');
  assert.equal(sampleFallback.profileContent.typography.fontSizePt, DEFAULT_TURKISH_TYPOGRAPHY_LOCK.fontSizePt);
  assert.equal(sampleFallback.profileContent.typography.leadingPt, DEFAULT_TURKISH_TYPOGRAPHY_LOCK.leadingPt);
});

async function submitMultiArticleOverflowComposition(params: {
  baseUrl: string;
  headers: Record<string, string>;
  fixture: Awaited<ReturnType<typeof setupMultiArticleOverflowProject>>;
  plan: { planId: string; version: number };
  profileRef: { profileId: string; profileVersion: number; profileContentSha256: string };
}) {
  const { baseUrl, headers, fixture, plan, profileRef } = params;
  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    projectId: fixture.projectId,
    idmlSourceFileId: fixture.idmlFile.fileId,
    idmlSourceSha256: fixture.idmlFile.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'issue' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef,
    capabilities: { inlineRuns: true, tables: true, notes: true, media: false, hyperlinks: false },
    articles: [
      await buildSignedArticleEntry(fixture.article1, 'makale-1.docx', 'u100'),
      await buildSignedArticleEntry(fixture.article2, 'makale-2.docx', 'u200'),
    ],
    idempotencyKey: 'multi-article-dna-v3-e2e-1',
  };
  const digest = await digestIssueCompositionProposal(proposal);
  const composeRes = await fetch(`${baseUrl}/api/issue-plans/${plan.planId}/compose-idml`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...proposal, proposalDigest: digest }),
  });
  assert.equal(composeRes.status, 201, `Expected 201, got ${composeRes.status}: ${await composeRes.clone().text()}`);
  return (await composeRes.json()) as {
    composition: {
      classification: string;
      nativeLayoutVerified: boolean;
      overset: string;
      producerBinding?: { profileRef: { profileId: string }; totalPagesUsed: number };
    };
    idmlDownloadUrl: string;
    nativeLayoutVerified: boolean;
  };
}

async function verifyProfileCatalogAndResolution(
  baseUrl: string,
  headers: Record<string, string>,
  projectId: string,
  idmlFileId: string,
) {
  const catalogRes = await fetch(`${baseUrl}/api/composition-profiles`, { headers });
  assert.equal(catalogRes.status, 200);
  const catalogBody = (await catalogRes.json()) as { profiles: Array<{ profileId: string }>; nativeLayoutVerified: boolean };
  assert.equal(catalogBody.nativeLayoutVerified, false);
  assert.deepEqual(
    catalogBody.profiles.map((pItem) => pItem.profileId),
    ['existing-story-v1', 'overflow-safe-v1', 'overflow-safe-dna-v3'],
  );

  const resolvedRes = await fetch(
    `${baseUrl}/api/projects/${projectId}/composition-profiles/resolved?sourceIdmlFileId=${encodeURIComponent(idmlFileId)}&targetPageBudget=24`,
    { headers },
  );
  assert.equal(resolvedRes.status, 200);
  const { resolved } = (await resolvedRes.json()) as {
    resolved: { profileRef: { profileId: string; profileVersion: number; profileContentSha256: string }; nativeLayoutVerified: boolean };
  };
  assert.equal(resolved.profileRef.profileId, 'overflow-safe-dna-v3');
  assert.equal(resolved.nativeLayoutVerified, false);

  const badPlanRes = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId,
      issueTitle: 'Hatalı Profil',
      targetPageBudget: 24,
      compositionProfileRef: { ...resolved.profileRef, profileContentSha256: '0'.repeat(64) },
      articles: [],
    }),
  });
  assert.equal(badPlanRes.status, 422);
  return resolved.profileRef;
}

test('T4 & T5: HTTP profile discovery, Design DNA resolution, and multi-article overflow composition with pre-threaded story, DOCX table, endnote, and Turkish UTF-8 fidelity', async () => {
  const { baseUrl, headers, cleanup } = await startOverflowTestServer();
  try {
    const fixture = await setupMultiArticleOverflowProject(baseUrl, headers);
    const profileRef = await verifyProfileCatalogAndResolution(baseUrl, headers, fixture.projectId, fixture.idmlFile.fileId);

    const plan = await createBoundMultiArticlePlan({
      baseUrl,
      headers,
      projectId: fixture.projectId,
      idmlFileId: fixture.idmlFile.fileId,
      knownArchetypeId: fixture.knownArchetypeId,
      article1Id: fixture.article1.article.articleId,
      article2Id: fixture.article2.article.articleId,
      profileRef,
    });
    const composeBody = await submitMultiArticleOverflowComposition({
      baseUrl,
      headers,
      fixture,
      plan,
      profileRef,
    });

    assert.equal(composeBody.nativeLayoutVerified, false);
    assert.equal(composeBody.composition.nativeLayoutVerified, false);
    assert.equal(composeBody.composition.overset, 'not-measured');
    assert.equal(composeBody.composition.classification, 'structurally-composed');
    assert.equal(composeBody.composition.producerBinding?.profileRef.profileId, 'overflow-safe-dna-v3');
    assert.ok((composeBody.composition.producerBinding?.totalPagesUsed ?? 0) > 2, 'Expected continuation pages to be added');

    const downloadRes = await fetch(`${baseUrl}${composeBody.idmlDownloadUrl}`, { headers });
    assert.equal(downloadRes.status, 200);
    await verifyComposedMultiArticleIdml(
      Buffer.from(await downloadRes.arrayBuffer()),
      fixture.sourceStylesXmlBytes,
      fixture.article2.article.segments.length,
    );
  } finally {
    await cleanup();
  }
});

async function buildT6ArticleFixture() {
  const docx = await buildWordDocx(
    [
      p('Başlık', 'Heading1'),
      p('Metin.', 'Normal', '<w:r><w:endnoteReference w:id="1"/></w:r>'),
      makeTableXml([['A', 'B'], ['1', '2']]),
    ].join(''),
    { 'word/endnotes.xml': makeEndnotesXml([{ id: '1', text: 'Sonnot metni.' }]) },
  );
  return parseDocxBuffer(docx, {
    articleId: 'art-t6',
    sourceFileId: 'docx-1',
    fileName: 't6.docx',
    isSampleData: false,
  });
}

test('T6: composerModel allows table/endnote blocks only when allowStructuredTablesAndEndnotes is enabled and signs producer/profileRef/capabilities', async () => {
  const article = await buildT6ArticleFixture();
  const tableBlock = article.segments.find((s) => s.role === 'table')!;
  const endnoteBlock = article.segments.find((s) => s.role === 'endnote')!;
  assert.ok(tableBlock && endnoteBlock);

  assert.equal(blockIsBlocked(tableBlock), true);
  assert.equal(blockIsBlocked(endnoteBlock), true);
  assert.equal(blockIsBlocked(tableBlock, { allowStructuredTablesAndEndnotes: true }), false);
  assert.equal(blockIsBlocked(endnoteBlock, { allowStructuredTablesAndEndnotes: true }), false);

  const groupsV3 = summarizeArticleStyleGroups(article.segments, { allowStructuredTablesAndEndnotes: true });
  assert.equal(groupsV3.reduce((sum, g) => sum + g.blockedCount, 0), 0);

  const roleStyles = Object.fromEntries(
    groupsV3.map((g) => [g.groupKey, { paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterStyleId: null }]),
  );
  const emphasisRequirements = extractArticleEmphasisRequirements(article.segments, null, groupsV3);
  const resolvedEmphasis = resolveArticleEmphasisState({ requirements: emphasisRequirements });

  const signed = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: { fileId: 'idml-1', sha256: sha256('idml') },
    plan: { planId: 'plan-1', version: 2 },
    mode: 'single',
    producer: 'overflow-safe-v1',
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    capabilities: { inlineRuns: true, tables: true, notes: true, media: false, hyperlinks: false },
    articleReadiness: [
      {
        article,
        blocks: article.segments,
        roleSummaries: [],
        styleGroups: groupsV3,
        emphasisRequirements,
        resolvedEmphasis,
        targetStoryId: 'u100',
        seededFromPlan: true,
        ready: true,
        blockedCount: 0,
        missingRolesCount: 0,
        missingEmphasisCount: 0,
        ambiguousEmphasisGroupsCount: 0,
      },
    ],
    articleMappings: {
      [article.articleId]: { targetStoryId: 'u100', seededFromPlan: true, roleStyles },
    },
  });

  assert.equal(signed.request.producer, 'overflow-safe-v1');
  assert.deepEqual(signed.request.profileRef, OVERFLOW_SAFE_V1_PROFILE_REF);
  assert.equal(signed.request.capabilities?.tables, true);
  assert.equal(signed.request.capabilities?.notes, true);
  assert.equal(signed.request.proposalDigest, signed.digest);
});
