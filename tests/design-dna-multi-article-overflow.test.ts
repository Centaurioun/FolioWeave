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
  type IssuePlanArticleItem,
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

/**
 * Builds a clean multi-story IDML fixture where:
 * - Story `u100` is a PRE-THREADED 2-frame story across 2 pages (`u100f1` -> `u100f2`)
 * - Story `u200` is a single-frame story on page 2 (`u200f1`)
 * Both have bounded heights so long editorial content triggers real overflow continuations.
 */
async function buildMultiStoryPreThreadedIdml(): Promise<Buffer> {
  const baseBuffer = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(baseBuffer);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  const fontsXml = zip.file('Resources/Fonts.xml') ? await zip.file('Resources/Fonts.xml')!.async('string') : null;
  const graphicXml = zip.file('Resources/Graphic.xml') ? await zip.file('Resources/Graphic.xml')!.async('string') : null;
  const containerXml =
    (await zip.file('META-INF/container.xml')?.async('string')) ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="designmap.xml" media-type="application/vnd.adobe.indesign-idml-package"/>
  </rootfiles>
</container>`;

  const spreadXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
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

  const story1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u100" StoryTitle="Makale 1">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Başlangıç metni 1</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;

  const story2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u200" StoryTitle="Makale 2">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Başlangıç metni 2</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;

  const outZip = new JSZip();
  outZip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  outZip.file('META-INF/container.xml', containerXml);
  outZip.file('Resources/Styles.xml', stylesXml);
  if (fontsXml) outZip.file('Resources/Fonts.xml', fontsXml);
  if (graphicXml) outZip.file('Resources/Graphic.xml', graphicXml);
  outZip.file('Spreads/Spread_sp_multi_1.xml', spreadXml);
  outZip.file('Stories/Story_u100.xml', story1Xml);
  outZip.file('Stories/Story_u200.xml', story2Xml);

  const designmapXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  ${fontsXml ? '<idPkg:Fonts src="Resources/Fonts.xml"/>' : ''}
  ${graphicXml ? '<idPkg:Graphic src="Resources/Graphic.xml"/>' : ''}
  <idPkg:Spread src="Spreads/Spread_sp_multi_1.xml"/>
  <idPkg:Story src="Stories/Story_u100.xml"/>
  <idPkg:Story src="Stories/Story_u200.xml"/>
</Document>`;
  outZip.file('designmap.xml', designmapXml);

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

test('T2 & T3: resolvePublicationCompositionProfile prioritizes verified approved Design DNA, then IDML styles, then default lock, and fails closed for sample/unapproved data', () => {
  const sourceHash = sha256('verified-idml-bytes');
  const styles: IdmlStyleRecord[] = [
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
  const approvedArchetype = makeSampleArchetype({ sourceSha256: sourceHash });

  // 1) Verified real project + approved archetype + matching owned IDML bytes -> design-dna-verified
  const verified = resolvePublicationCompositionProfile({
    project: { projectId: 'proj-real', isSampleData: false },
    archetypes: [approvedArchetype],
    verifiedSourceIdmlFiles: [
      { fileId: 'file-1', sha256: sourceHash, isSampleData: false, status: 'parsed', bytesExistAndMatch: true },
    ],
    sourceIdmlStyles: styles,
    targetPageBudget: 48,
  });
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

  // Deterministic SHA-256 across repeated calls
  const verifiedAgain = resolvePublicationCompositionProfile({
    project: { projectId: 'proj-real', isSampleData: false },
    archetypes: [approvedArchetype],
    verifiedSourceIdmlFiles: [
      { fileId: 'file-1', sha256: sourceHash, isSampleData: false, status: 'parsed', bytesExistAndMatch: true },
    ],
    sourceIdmlStyles: styles,
    targetPageBudget: 48,
  });
  assert.deepEqual(verifiedAgain.profileRef, verified.profileRef);

  // 2) Unapproved (inferred) archetype -> falls back to IDML style (11pt / 15.5pt)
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

  // 3) Sample project -> NEVER uses Design DNA even with approved archetype; falls back to IDML style or default lock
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

test('T4 & T5: HTTP profile discovery, Design DNA resolution, and multi-article overflow composition with pre-threaded story, DOCX table, endnote, and Turkish UTF-8 fidelity', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-dna-multi-overflow-'));
  const token = 'test-local-api-token-for-dna-v3-overflow-99999';
  const repository = await createLeasedTestProjectRepository(tempDir);
  const app = await createAppServer({ dataRoot: tempDir, projectRepository: repository, localApiToken: token });
  const server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const headers = {
    'x-folioweave-local-token': token,
    origin: baseUrl,
  };

  try {
    // 1) GET /api/composition-profiles
    const catalogRes = await fetch(`${baseUrl}/api/composition-profiles`, { headers });
    assert.equal(catalogRes.status, 200);
    const catalogBody = (await catalogRes.json()) as { profiles: Array<{ profileId: string }>; nativeLayoutVerified: boolean };
    assert.equal(catalogBody.nativeLayoutVerified, false);
    assert.deepEqual(
      catalogBody.profiles.map((pItem) => pItem.profileId),
      ['existing-story-v1', 'overflow-safe-v1', 'overflow-safe-dna-v3'],
    );

    // 2) Create real project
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

    // 3) Upload multi-story pre-threaded IDML
    const idmlBuffer = await buildMultiStoryPreThreadedIdml();
    const idmlSourceZip = await JSZip.loadAsync(idmlBuffer);
    const sourceStylesXmlBytes = await idmlSourceZip.file('Resources/Styles.xml')!.async('nodebuffer');
    const idmlForm = new FormData();
    idmlForm.append('file', new Blob([new Uint8Array(idmlBuffer)], { type: 'application/octet-stream' }), 'sayi-42.idml');
    const idmlUploadRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
      method: 'POST',
      headers,
      body: idmlForm,
    });
    assert.equal(idmlUploadRes.status, 201);
    const { file: idmlFile } = (await idmlUploadRes.json()) as { file: { fileId: string; sha256: string } };

    // 4) Upload Article 1 DOCX: long Turkish paragraphs + XML special chars + DOCX table + linked endnote
    const longTurkishPara =
      'İstanbul, İzmir ve Şanlıurfa özelinde çağdaş dergi mizanpajı; ğ, ü, ş, ı, İ, ö, ç karakterleri ile "A & B < C > D" dizgi bütünlüğünü taşma korumalı biçimde korur. '.repeat(
        6,
      );
    const article1Body = [
      p('Birinci Makale: Taşma & Tablo Bütünlüğü', 'Heading1'),
      p(
        `${longTurkishPara} Bu cümle sonnota atıf yapar.`,
        'Normal',
        '<w:r><w:endnoteReference w:id="1"/></w:r>',
      ),
      makeTableXml([
        ['Bölge', 'Ölçüm & Not'],
        ['İstanbul', 'Çift sütun <örnek>'],
        ['İzmir', 'Bağlantılı çerçeve "test"'],
      ]),
      p(longTurkishPara, 'Normal'),
      p(longTurkishPara, 'Normal'),
    ].join('');
    const article1Docx = await buildWordDocx(article1Body, {
      'word/endnotes.xml': makeEndnotesXml([
        { id: '1', text: 'Sonnot 1: Doğrulanmış Türkçe tipografi & mizanpaj kaynağı.' },
      ]),
    });

    const docx1Form = new FormData();
    docx1Form.append('file', new Blob([new Uint8Array(article1Docx)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'makale-1.docx');
    const docx1Res = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
      method: 'POST',
      headers,
      body: docx1Form,
    });
    assert.equal(docx1Res.status, 201);
    const { file: docx1File, article: article1 } = (await docx1Res.json()) as {
      file: { fileId: string; sha256: string };
      article: { articleId: string; segments: Array<{ sourceBlockId: string; orderIndex: number; role: string; preservationStatus: string; text: string }> };
    };

    // 5) Upload Article 2 DOCX: long Turkish prose that overflows story u200
    const article2Body = [
      p('İkinci Makale: Çoklu Makale Tek Geçişli Dizgi', 'Heading1'),
      p(`İkinci makale gövdesi: ${longTurkishPara}`, 'Normal'),
      p(`Devam paragrafı: ${longTurkishPara}`, 'Normal'),
      p(`Sonuç paragrafı: ${longTurkishPara}`, 'Normal'),
    ].join('');
    const article2Docx = await buildWordDocx(article2Body);
    const docx2Form = new FormData();
    docx2Form.append('file', new Blob([new Uint8Array(article2Docx)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'makale-2.docx');
    const docx2Res = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
      method: 'POST',
      headers,
      body: docx2Form,
    });
    assert.equal(docx2Res.status, 201);
    const { file: docx2File, article: article2 } = (await docx2Res.json()) as {
      file: { fileId: string; sha256: string };
      article: { articleId: string; segments: Array<{ sourceBlockId: string; orderIndex: number; role: string; preservationStatus: string; text: string }> };
    };

    // 5b) Fetch project snapshot to obtain a registered archetypeId
    const snapRes = await fetch(`${baseUrl}/api/projects/${project.projectId}`, { headers });
    assert.equal(snapRes.status, 200);
    const snapBody = (await snapRes.json()) as {
      archetypes: Array<{ archetypeId: string }>;
    };
    const knownArchetypeId = snapBody.archetypes[0]?.archetypeId;
    assert.ok(knownArchetypeId, 'Expected at least one registered archetype in workspace snapshot');

    // 6) Resolve project composition profile via HTTP
    const resolvedRes = await fetch(
      `${baseUrl}/api/projects/${project.projectId}/composition-profiles/resolved?sourceIdmlFileId=${encodeURIComponent(idmlFile.fileId)}&targetPageBudget=24`,
      { headers },
    );
    assert.equal(resolvedRes.status, 200);
    const resolvedBody = (await resolvedRes.json()) as {
      resolved: {
        profileRef: { profileId: string; profileVersion: number; profileContentSha256: string };
        provenanceSource: string;
        nativeLayoutVerified: boolean;
      };
    };
    assert.equal(resolvedBody.resolved.profileRef.profileId, 'overflow-safe-dna-v3');
    assert.equal(resolvedBody.resolved.nativeLayoutVerified, false);

    // 7) Verify tampered profileRef is rejected by POST /api/issue-plans
    const badPlanRes = await fetch(`${baseUrl}/api/issue-plans`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.projectId,
        issueTitle: 'Hatalı Profil',
        targetPageBudget: 24,
        compositionProfileRef: {
          ...resolvedBody.resolved.profileRef,
          profileContentSha256: '0'.repeat(64),
        },
        articles: [],
      }),
    });
    assert.equal(badPlanRes.status, 422);

    // 8) Create issue plan bound to the resolved overflow-safe-dna-v3 profileRef with 2 confirmed articles
    const planRes = await fetch(`${baseUrl}/api/issue-plans`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.projectId,
        issueTitle: 'Sayı 42 — Çoklu Makale Taşma',
        issueNumber: '42',
        targetPageBudget: 24,
        compositionProfileRef: resolvedBody.resolved.profileRef,
        articles: [
          {
            articleId: article1.articleId,
            position: 1,
            sectionLabel: 'Dosya',
            archetypeCandidates: [knownArchetypeId],
            estimatedPages: {
              min: 1,
              max: 3,
              source: 'heuristic-unmeasured',
            },
            bindingStatus: 'confirmed',
            targetIssueFileId: idmlFile.fileId,
            targetStoryId: 'u100',
            locked: false,
            reviewRequired: false,
          },
          {
            articleId: article2.articleId,
            position: 2,
            sectionLabel: 'Kültür',
            archetypeCandidates: [knownArchetypeId],
            estimatedPages: {
              min: 1,
              max: 3,
              source: 'heuristic-unmeasured',
            },
            bindingStatus: 'confirmed',
            targetIssueFileId: idmlFile.fileId,
            targetStoryId: 'u200',
            locked: false,
            reviewRequired: false,
          },
        ],
      }),
    });
    assert.equal(planRes.status, 201, `Expected 201, got ${planRes.status}: ${await planRes.clone().text()}`);
    const { plan } = (await planRes.json()) as {
      plan: { planId: string; version: number; articles: IssuePlanArticleItem[] };
    };

    // 9) Compute loss report digests for both articles
    const comp1 = await compileDocxFidelity(article1Docx, {
      articleId: article1.articleId,
      sourceFileId: docx1File.fileId,
      fileName: 'makale-1.docx',
    });
    const comp2 = await compileDocxFidelity(article2Docx, {
      articleId: article2.articleId,
      sourceFileId: docx2File.fileId,
      fileName: 'makale-2.docx',
    });
    const lossDigest1 = computeDocxLossReportDigest(comp1.lossReport);
    const lossDigest2 = computeDocxLossReportDigest(comp2.lossReport);

    const buildRoleMappings = (segments: Array<{ role: string }>) => {
      const seen = new Set<string>();
      const mappings: Array<{ role: string; paragraphStyleId: string }> = [];
      for (const seg of segments) {
        if (seen.has(seg.role)) continue;
        seen.add(seg.role);
        mappings.push({
          role: seg.role,
          paragraphStyleId: seg.role === 'headline' || seg.role === 'heading' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
        });
      }
      return mappings;
    };

    // 10) Sign & submit multi-article overflow-safe-dna-v3 composition request
    const proposal = {
      schemaVersion: SCHEMA_VERSION,
      projectId: project.projectId,
      idmlSourceFileId: idmlFile.fileId,
      idmlSourceSha256: idmlFile.sha256,
      planId: plan.planId,
      planVersion: plan.version,
      mode: 'issue' as const,
      producer: 'overflow-safe-v1' as const,
      profileRef: resolvedBody.resolved.profileRef,
      capabilities: {
        inlineRuns: true,
        tables: true,
        notes: true,
        media: false,
        hyperlinks: false,
      },
      articles: [
        {
          articleId: article1.articleId,
          docxFileId: docx1File.fileId,
          docxSha256: docx1File.sha256,
          targetStoryId: 'u100',
          lossReportDigest: lossDigest1,
          roleStyleMappings: buildRoleMappings(article1.segments),
          blocks: article1.segments.map((seg) => ({
            sourceBlockId: seg.sourceBlockId,
            orderIndex: seg.orderIndex,
            role: seg.role,
            preservationStatus: seg.preservationStatus,
          })),
        },
        {
          articleId: article2.articleId,
          docxFileId: docx2File.fileId,
          docxSha256: docx2File.sha256,
          targetStoryId: 'u200',
          lossReportDigest: lossDigest2,
          roleStyleMappings: buildRoleMappings(article2.segments),
          blocks: article2.segments.map((seg) => ({
            sourceBlockId: seg.sourceBlockId,
            orderIndex: seg.orderIndex,
            role: seg.role,
            preservationStatus: seg.preservationStatus,
          })),
        },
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
    const composeBody = (await composeRes.json()) as {
      composition: {
        classification: string;
        nativeLayoutVerified: boolean;
        overset: string;
        producerBinding?: {
          producer: string;
          profileRef: { profileId: string };
          totalPagesUsed: number;
          orderedFrameIds: string[];
        };
      };
      idmlDownloadUrl: string;
      nativeLayoutVerified: boolean;
    };

    assert.equal(composeBody.nativeLayoutVerified, false);
    assert.equal(composeBody.composition.nativeLayoutVerified, false);
    assert.equal(composeBody.composition.overset, 'not-measured');
    assert.equal(composeBody.composition.classification, 'structurally-composed');
    assert.equal(composeBody.composition.producerBinding?.profileRef.profileId, 'overflow-safe-dna-v3');
    assert.ok((composeBody.composition.producerBinding?.totalPagesUsed ?? 0) > 2, 'Expected continuation pages to be added');

    // 11) Download composed IDML and independently verify archive integrity, Styles.xml byte-identity, threads, table XML, endnote & Turkish text
    const downloadRes = await fetch(`${baseUrl}${composeBody.idmlDownloadUrl}`, { headers });
    assert.equal(downloadRes.status, 200);
    const composedBuffer = Buffer.from(await downloadRes.arrayBuffer());
    const composedZip = await JSZip.loadAsync(composedBuffer);
    const outputStylesXmlBytes = await composedZip.file('Resources/Styles.xml')!.async('nodebuffer');
    assert.ok(outputStylesXmlBytes.equals(sourceStylesXmlBytes), 'Resources/Styles.xml must remain byte-identical');

    const outputSession = await inspectIdmlArchiveSession(composedBuffer, {
      fileId: 'composed-out',
      fileName: 'composed-out.idml',
    });
    const rawFlows = analyzeStoryFlows(outputSession.report);
    const flow2 = rawFlows.find((f) => f.storyId === 'u200');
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

    // Zero frame ID collisions between stories
    const allFrameIds = [...(flow1?.orderedFrameIds ?? []), ...(flow2?.orderedFrameIds ?? [])];
    assert.equal(new Set(allFrameIds).size, allFrameIds.length, 'Frame IDs across stories must be collision-free');

    // Verify Story 1 XML contains <Table> with exact Turkish cell content and preserved endnote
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

    // Verify Story 2 exact Turkish text
    const story2XmlOut = await composedZip.file('Stories/Story_u200.xml')!.async('string');
    const extracted2 = extractStoryParagraphsFromXml(story2XmlOut);
    assert.equal(extracted2.length, article2.segments.length);
    assert.ok(extracted2[0]!.text.includes('İkinci Makale: Çoklu Makale Tek Geçişli Dizgi'));

    const lockedPlanUpdateRes = await fetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: plan.version,
        articles: plan.articles.map((article, index) => index === 0 ? { ...article, locked: true } : article),
      }),
    });
    assert.equal(lockedPlanUpdateRes.status, 200, await lockedPlanUpdateRes.clone().text());
    const { plan: lockedPlan } = (await lockedPlanUpdateRes.json()) as { plan: { planId: string; version: number } };
    const lockedProposal = {
      ...proposal,
      planVersion: lockedPlan.version,
      idempotencyKey: 'multi-article-dna-v3-locked-refusal',
    };
    const lockedDigest = await digestIssueCompositionProposal(lockedProposal);
    const lockedComposeRes = await fetch(`${baseUrl}/api/issue-plans/${lockedPlan.planId}/compose-idml`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...lockedProposal, proposalDigest: lockedDigest }),
    });
    assert.equal(lockedComposeRes.status, 422);
    assert.match(await lockedComposeRes.text(), /OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED/);

    const sharedTargetPlanUpdateRes = await fetch(`${baseUrl}/api/issue-plans/${plan.planId}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: lockedPlan.version,
        articles: plan.articles.map((article, index) => index === 1 ? { ...article, targetStoryId: 'u100' } : article),
      }),
    });
    assert.equal(sharedTargetPlanUpdateRes.status, 200, await sharedTargetPlanUpdateRes.clone().text());
    const { plan: sharedTargetPlan } = (await sharedTargetPlanUpdateRes.json()) as { plan: { planId: string; version: number } };
    const competingProposal = {
      ...proposal,
      planVersion: sharedTargetPlan.version,
      articles: proposal.articles.map((article, index) => index === 1 ? { ...article, targetStoryId: 'u100' } : article),
      idempotencyKey: 'multi-article-dna-v3-shared-target-refusal',
    };
    const competingDigest = await digestIssueCompositionProposal(competingProposal);
    const competingComposeRes = await fetch(`${baseUrl}/api/issue-plans/${sharedTargetPlan.planId}/compose-idml`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...competingProposal, proposalDigest: competingDigest }),
    });
    assert.equal(competingComposeRes.status, 400);
    const competingBody = (await competingComposeRes.json()) as { error: string; details: Array<{ message: string }> };
    assert.equal(competingBody.error, 'INVALID_COMPOSITION_REQUEST');
    assert.ok(competingBody.details.some((detail) => detail.message === 'Target story identifiers must be unique.'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('T6: composerModel allows table/endnote blocks only when allowStructuredTablesAndEndnotes is enabled and signs producer/profileRef/capabilities', async () => {
  const docx = await buildWordDocx(
    [
      p('Başlık', 'Heading1'),
      p('Metin.', 'Normal', '<w:r><w:endnoteReference w:id="1"/></w:r>'),
      makeTableXml([['A', 'B'], ['1', '2']]),
    ].join(''),
    { 'word/endnotes.xml': makeEndnotesXml([{ id: '1', text: 'Sonnot metni.' }]) },
  );
  const article = await parseDocxBuffer(docx, {
    articleId: 'art-t6',
    sourceFileId: 'docx-1',
    fileName: 't6.docx',
    isSampleData: false,
  });

  const tableBlock = article.segments.find((s) => s.role === 'table')!;
  const endnoteBlock = article.segments.find((s) => s.role === 'endnote')!;
  assert.ok(tableBlock && endnoteBlock);

  // Default (existing-story-v1 / overflow-safe-v1): still blocked
  assert.equal(blockIsBlocked(tableBlock), true);
  assert.equal(blockIsBlocked(endnoteBlock), true);

  // overflow-safe-dna-v3: unblocked
  assert.equal(blockIsBlocked(tableBlock, { allowStructuredTablesAndEndnotes: true }), false);
  assert.equal(blockIsBlocked(endnoteBlock, { allowStructuredTablesAndEndnotes: true }), false);

  const groupsV3 = summarizeArticleStyleGroups(article.segments, { allowStructuredTablesAndEndnotes: true });
  assert.equal(groupsV3.reduce((sum, g) => sum + g.blockedCount, 0), 0);

  const roleStyles: Record<string, { paragraphStyleId: string | null; characterStyleId: string | null }> = {};
  for (const g of groupsV3) {
    roleStyles[g.groupKey] = { paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterStyleId: null };
  }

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
