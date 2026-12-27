import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import {
  adaptSpreadBoundsToPageLocal,
  assertPageLocalBounds,
  inspectIdmlBuffer,
  tagBounds,
  type PageLocalBounds,
  type RawObjectBounds,
  type SpreadWorldBounds,
} from '../packages/idml-core/src/index.ts';
import {
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/multi-frame.ts';
import {
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
} from '../packages/contracts/src/index.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import {
  buildOverflowSolverInitialFrame,
  composeOverflowSafeV1,
  CompositionRefusalError,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

async function buildOverflowRequestForBuffers(
  sourceIdmlBytes: Buffer,
  sourceDocxBytes: Buffer,
  targetStoryId = 'u201',
) {
  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'article-coord-1',
    sourceFileId: 'docx-file-1',
    fileName: 'article.docx',
  });
  const compiled = await compileDocxFidelity(sourceDocxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'composition-source.docx',
  });
  const lossReportDigest = computeDocxLossReportDigest(compiled.lossReport);
  const styleForRole = (role: string) =>
    role === 'headline'
      ? 'ParagraphStyle/Baslik_Ana'
      : role === 'subtitle'
        ? 'ParagraphStyle/Spot_Giris'
        : 'ParagraphStyle/Govde_Metin';

  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-coord-test',
    idmlSourceFileId: 'idml-file-1',
    idmlSourceSha256: sha256(sourceIdmlBytes),
    planId: 'plan-coord-test',
    planVersion: 2,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [
      {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId,
        lossReportDigest,
        roleStyleMappings: [...new Set(article.segments.map((s) => s.role))].map((role) => ({
          role,
          paragraphStyleId: styleForRole(role),
        })),
        blocks: article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
    ],
    idempotencyKey: 'coord-test-key-1',
  };
  const request: IssueCompositionRequest = {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  };
  return { article, request };
}

async function buildCenteredPathTemplateIdml(options: {
  marginPt: number | null;
  marginLocation?: 'page' | 'preferences' | 'both' | 'none';
  pageItemTransform?: string;
  frameItemTransform?: string;
  pageMarginOverridePt?: number;
}): Promise<{ buffer: Buffer; expectedFrameTransform: string; expectedPathGeometry: string }> {
  const base = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const zip = await JSZip.loadAsync(base);

  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = options.marginPt ?? 36;
  const halfW = Number(((pageWidth - margin * 2) / 2).toFixed(4));
  const halfH = Number(((pageHeight - margin * 2) / 2).toFixed(4));

  const pageTransform = options.pageItemTransform ?? '1 0 0 1 595.28 12';
  // Parse page translation so the centered frame lands cleanly inside the page
  const pParts = pageTransform.trim().split(/\s+/).map(Number);
  const pageTx = Number.isFinite(pParts[4]) ? pParts[4]! : 0;
  const pageTy = Number.isFinite(pParts[5]) ? pParts[5]! : 0;
  const centerX = Number((pageTx + pageWidth / 2).toFixed(4));
  const centerY = Number((pageTy + pageHeight / 2).toFixed(4));
  const frameTransform = options.frameItemTransform ?? `1 0 0 1 ${centerX} ${centerY}`;

  const pathGeometryXml = `<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray><PathPointType Anchor="${-halfW} ${-halfH}" LeftDirection="${-halfW} ${-halfH}" RightDirection="${-halfW} ${-halfH}"/><PathPointType Anchor="${-halfW} ${halfH}" LeftDirection="${-halfW} ${halfH}" RightDirection="${-halfW} ${halfH}"/><PathPointType Anchor="${halfW} ${halfH}" LeftDirection="${halfW} ${halfH}" RightDirection="${halfW} ${halfH}"/><PathPointType Anchor="${halfW} ${-halfH}" LeftDirection="${halfW} ${-halfH}" RightDirection="${halfW} ${-halfH}"/></PathPointArray></GeometryPathType></PathGeometry></Properties>`;

  const location = options.marginLocation ?? (options.marginPt === null ? 'none' : 'page');
  const prefMarginXml =
    options.marginPt !== null && (location === 'preferences' || location === 'both')
      ? `  <MarginPreference ColumnCount="1" ColumnGutter="12" Top="${options.marginPt}" Bottom="${options.marginPt}" Left="${options.marginPt}" Right="${options.marginPt}"/>\n`
      : '';
  zip.file(
    'Resources/Preferences.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Preferences xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <ViewPreference HorizontalMeasurementUnits="Points" VerticalMeasurementUnits="Points"/>
  <DocumentPreference PageWidth="${pageWidth}" PageHeight="${pageHeight}" FacingPages="false"/>
${prefMarginXml}</idPkg:Preferences>`,
  );

  const pageMarginValue = options.pageMarginOverridePt ?? options.marginPt;
  const pageNodeXml =
    pageMarginValue !== null && (location === 'page' || location === 'both')
      ? `<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 ${pageHeight} ${pageWidth}" ItemTransform="${pageTransform}">
      <MarginPreference ColumnCount="1" ColumnGutter="12" Top="${pageMarginValue}" Bottom="${pageMarginValue}" Left="${pageMarginValue}" Right="${pageMarginValue}"/>
    </Page>`
      : `<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 ${pageHeight} ${pageWidth}" ItemTransform="${pageTransform}"/>`;

  zip.file(
    'Spreads/Spread_u101.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u101">
    ${pageNodeXml}
    <TextFrame Self="tf_article_1" Name="tf_article_1" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="u_layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" ItemTransform="${frameTransform}">
      ${pathGeometryXml}
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`,
  );

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
  });
  return {
    buffer,
    expectedFrameTransform: frameTransform,
    expectedPathGeometry: pathGeometryXml,
  };
}

test('coordinate-space adapter enforces tagged bounds at compile time and runtime and converts via invertTransform', () => {
  const rawBounds: RawObjectBounds = tagBounds('raw-object', {
    top: -384.945,
    left: -261.64,
    bottom: 384.945,
    right: 261.64,
  });
  const spreadBounds: SpreadWorldBounds = tagBounds('spread-world', {
    top: 48,
    left: 631.28,
    bottom: 817.89,
    right: 1154.56,
  });

  // Compile-time rejection of wrong coordinate-space tags:
  const verifyCompileTimeTypes = () => {
    // @ts-expect-error raw-object bounds cannot be passed where page-local bounds are required
    assertPageLocalBounds(rawBounds);
    // @ts-expect-error spread-world bounds cannot be passed where page-local bounds are required
    assertPageLocalBounds(spreadBounds);
    buildOverflowSolverInitialFrame({
      frameId: 'tf_1',
      pageId: 'p1',
      spreadId: 'u101',
      columnCount: 1,
      columnGutterPt: 0,
      // @ts-expect-error raw-object bounds cannot be passed to solver initial frame builder
      frameBounds: rawBounds,
      pageBounds: tagBounds('page-local', { top: 0, left: 0, bottom: 841.89, right: 595.28 }),
    });
  };
  void verifyCompileTimeTypes;

  // Runtime rejection of wrong coordinate-space tags:
  assert.throws(
    () => assertPageLocalBounds(rawBounds as unknown as PageLocalBounds),
    /Expected page-local coordinateSpace bounds, received "raw-object"/,
  );
  assert.throws(
    () => assertPageLocalBounds(spreadBounds as unknown as PageLocalBounds),
    /Expected page-local coordinateSpace bounds, received "spread-world"/,
  );
  const wrongInputTag = adaptSpreadBoundsToPageLocal({
    frameSpreadBounds: rawBounds as unknown as SpreadWorldBounds,
    pageTransform: '1 0 0 1 0 0',
    frameTransform: '1 0 0 1 0 0',
  });
  assert.equal(wrongInputTag.status, 'unsupported');
  assert.equal(wrongInputTag.code, 'INVALID_COORDINATE_SPACE');

  // Valid spread-world -> page-local conversion via invertTransform(pageTransform):
  const adapted = adaptSpreadBoundsToPageLocal({
    frameSpreadBounds: spreadBounds,
    pageTransform: '1 0 0 1 595.28 12',
    frameTransform: '1 0 0 1 892.92 432.945',
  });
  assert.equal(adapted.status, 'resolved');
  assert.equal(adapted.bounds.coordinateSpace, 'page-local');
  assert.ok(Math.abs(adapted.bounds.bounds.top - 36) < 1e-6);
  assert.ok(Math.abs(adapted.bounds.bounds.left - 36) < 1e-6);
  assert.ok(Math.abs(adapted.bounds.bounds.bottom - 805.89) < 1e-6);
  assert.ok(Math.abs(adapted.bounds.bounds.right - 559.28) < 1e-6);

  // Reject rotated, skewed, singular, and missing transforms fail-closed:
  for (const [label, pageTransform, frameTransform] of [
    ['rotated frame', '1 0 0 1 0 0', '0.8660254 0.5 -0.5 0.8660254 200 200'],
    ['90-deg rotated frame', '1 0 0 1 0 0', '0 1 -1 0 200 200'],
    ['skewed frame', '1 0 0 1 0 0', '1 0 0.25 1 200 200'],
    ['singular frame', '1 0 0 1 0 0', '0 0 0 0 200 200'],
    ['missing frame transform', '1 0 0 1 0 0', undefined],
    ['rotated page', '0.8660254 0.5 -0.5 0.8660254 0 0', '1 0 0 1 200 200'],
    ['singular page', '0 0 0 0 0 0', '1 0 0 1 200 200'],
    ['missing page transform', undefined, '1 0 0 1 200 200'],
  ] as const) {
    const res = adaptSpreadBoundsToPageLocal({
      frameSpreadBounds: spreadBounds,
      pageTransform,
      frameTransform,
    });
    assert.equal(res.status, 'unsupported', `${label} must be rejected`);
    assert.equal(res.code, 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM', `${label} must return OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM`);
  }
});

test('inspectIdmlBuffer extracts MarginPreference from Page and Preferences.xml without synthesizing defaults', async () => {
  const pageOverride = await buildCenteredPathTemplateIdml({
    marginPt: 36,
    marginLocation: 'both',
    pageMarginOverridePt: 48,
  });
  const reportOverride = await inspectIdmlBuffer(pageOverride.buffer, {
    fileId: 'margin-override',
    fileName: 'margin-override.idml',
  });
  assert.deepEqual(reportOverride.documentMarginPreference, {
    top: 36,
    right: 36,
    bottom: 36,
    left: 36,
    source: 'preferences',
  });
  const docSpreadOverride = reportOverride.spreads.find((s) => s.spreadId === 'u101')!;
  assert.deepEqual(docSpreadOverride.pages[0]!.marginPreference, {
    top: 48,
    right: 48,
    bottom: 48,
    left: 48,
    source: 'page',
  });

  const prefOnly = await buildCenteredPathTemplateIdml({
    marginPt: 48,
    marginLocation: 'preferences',
  });
  const reportPrefOnly = await inspectIdmlBuffer(prefOnly.buffer, {
    fileId: 'margin-pref',
    fileName: 'margin-pref.idml',
  });
  const docSpreadPrefOnly = reportPrefOnly.spreads.find((s) => s.spreadId === 'u101')!;
  assert.deepEqual(docSpreadPrefOnly.pages[0]!.marginPreference, {
    top: 48,
    right: 48,
    bottom: 48,
    left: 48,
    source: 'preferences',
  });

  const missing = await buildCenteredPathTemplateIdml({
    marginPt: null,
    marginLocation: 'none',
  });
  const reportMissing = await inspectIdmlBuffer(missing.buffer, {
    fileId: 'margin-missing',
    fileName: 'margin-missing.idml',
  });
  assert.equal(reportMissing.documentMarginPreference, null);
  const docSpreadMissing = reportMissing.spreads.find((s) => s.spreadId === 'u101')!;
  assert.equal(docSpreadMissing.pages[0]!.marginPreference, null);
});

test('composeOverflowSafeV1 composes 36pt and 48pt MarginPreference templates with centered PathGeometry and preserves existing frame transform untouched', async () => {
  const sourceDocxBytes = await buildSyntheticDocxBuffer('turkish-multipage-article');

  for (const [marginPt, marginLocation] of [
    [36, 'page'],
    [48, 'preferences'],
  ] as const) {
    const template = await buildCenteredPathTemplateIdml({
      marginPt,
      marginLocation,
      pageItemTransform: '1 0 0 1 595.28 12',
    });
    const { article, request } = await buildOverflowRequestForBuffers(template.buffer, sourceDocxBytes);

    const result = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes: template.buffer,
      article,
      sourceDocxBytes,
    });

    assert.ok(result.totalPagesUsed >= 2, `${marginPt}pt template must expand onto continuation pages`);
    assert.equal(result.totalFramesUsed, result.totalPagesUsed);
    assert.equal(result.structuralValidationReport.nativeLayoutVerified, false);

    // Inspect output Spread_u101.xml: existing frame tf_article_1 must keep its exact
    // ItemTransform and centered PathGeometry, with ONLY PreviousTextFrame/NextTextFrame updated.
    const outZip = await JSZip.loadAsync(result.buffer);
    const outSpreadXml = await outZip.file('Spreads/Spread_u101.xml')!.async('string');
    const tfMatch = outSpreadXml.match(/<TextFrame\b[^>]*Self="tf_article_1"[\s\S]*?<\/TextFrame>/);
    assert.ok(tfMatch, 'existing frame tf_article_1 must remain in Spread_u101.xml');
    const tfXml = tfMatch[0];
    assert.ok(
      tfXml.includes(`ItemTransform="${template.expectedFrameTransform}"`),
      `existing frame ItemTransform must remain untouched (${template.expectedFrameTransform})`,
    );
    assert.ok(
      tfXml.includes(template.expectedPathGeometry),
      'existing frame centered PathGeometry must remain untouched',
    );
    assert.ok(tfXml.includes('PreviousTextFrame="n"'));
    assert.ok(!tfXml.includes('NextTextFrame="n"'), 'existing frame must link to continuation frame');
  }
});

test('composeOverflowSafeV1 fails closed with OVERFLOW_TEMPLATE_MARGINS_MISSING when MarginPreference is omitted', async () => {
  const sourceDocxBytes = await buildSyntheticDocxBuffer('turkish-multipage-article');
  const template = await buildCenteredPathTemplateIdml({
    marginPt: null,
    marginLocation: 'none',
  });
  const { article, request } = await buildOverflowRequestForBuffers(template.buffer, sourceDocxBytes);

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes: template.buffer,
        article,
        sourceDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_TEMPLATE_MARGINS_MISSING',
  );
});

test('composeOverflowSafeV1 fails closed with OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM on rotated, skewed, or singular existing frames and pages', async () => {
  const sourceDocxBytes = await buildSyntheticDocxBuffer('turkish-multipage-article');

  for (const [label, opts] of [
    ['rotated existing frame', { frameItemTransform: '0.8660254 0.5 -0.5 0.8660254 892.92 432.945' }],
    ['skewed existing frame', { frameItemTransform: '1 0 0.2 1 892.92 432.945' }],
    ['singular existing frame', { frameItemTransform: '0 0 0 0 892.92 432.945' }],
    ['rotated page', { pageItemTransform: '0.8660254 0.5 -0.5 0.8660254 595.28 12' }],
    ['singular page', { pageItemTransform: '0 0 0 0 595.28 12' }],
  ] as const) {
    const template = await buildCenteredPathTemplateIdml({
      marginPt: 36,
      marginLocation: 'page',
      ...opts,
    });
    const { article, request } = await buildOverflowRequestForBuffers(template.buffer, sourceDocxBytes);

    await assert.rejects(
      () =>
        composeOverflowSafeV1({
          request,
          sourceIdmlBytes: template.buffer,
          article,
          sourceDocxBytes,
        }),
      (error: unknown) =>
        error instanceof CompositionRefusalError &&
        error.refusalCode === 'OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM',
      `${label} must fail closed with OVERFLOW_UNSUPPORTED_FRAME_TRANSFORM`,
    );
  }
});

test('composeMultiFrameIdmlPackage blocks existing frame geometry rewrite unless allowExistingFrameGeometryRewrite: true is explicitly set', async () => {
  const template = await buildCenteredPathTemplateIdml({
    marginPt: 36,
    marginLocation: 'page',
  });

  // 1. Default (without allowExistingFrameGeometryRewrite): passing geometricBounds on existing frame fails closed.
  await assert.rejects(
    () =>
      composeMultiFrameIdmlPackage({
        source: template.buffer,
        storyId: 'u201',
        paragraphs: [{ text: 'Örnek paragraf.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        frames: [
          {
            frameId: 'tf_article_1',
            spreadId: 'u101',
            pageId: 'p1',
            geometricBounds: [36, 36, 805.89, 559.28],
          },
        ],
      }),
    /EXISTING_FRAME_GEOMETRY_REWRITE_FORBIDDEN/,
  );

  // 2. Default link-only (no geometricBounds on existing frame): succeeds and preserves source ItemTransform & PathGeometry.
  const linkOnly = await composeMultiFrameIdmlPackage({
    source: template.buffer,
    storyId: 'u201',
    paragraphs: [{ text: 'Örnek paragraf.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
    frames: [
      { frameId: 'tf_article_1', spreadId: 'u101', pageId: 'p1' },
      {
        frameId: 'tf_cont_1',
        spreadId: 'fw_spread_1',
        pageId: 'fw_page_2',
        pageName: '2',
        pageBounds: [0, 0, 841.89, 595.28],
        geometricBounds: [36, 36, 805.89, 559.28],
      },
    ],
  });
  const linkOnlyZip = await JSZip.loadAsync(linkOnly.buffer);
  const linkOnlySpread = await linkOnlyZip.file('Spreads/Spread_u101.xml')!.async('string');
  assert.ok(linkOnlySpread.includes(`ItemTransform="${template.expectedFrameTransform}"`));
  assert.ok(linkOnlySpread.includes(template.expectedPathGeometry));
  assert.ok(linkOnlySpread.includes('NextTextFrame="tf_cont_1"'));

  // 3. Explicit opt-in allowExistingFrameGeometryRewrite: true permits geometry rewrite.
  const explicitRewrite = await composeMultiFrameIdmlPackage({
    source: template.buffer,
    storyId: 'u201',
    allowExistingFrameGeometryRewrite: true,
    paragraphs: [{ text: 'Örnek paragraf.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
    frames: [
      {
        frameId: 'tf_article_1',
        spreadId: 'u101',
        pageId: 'p1',
        geometricBounds: [36, 36, 805.89, 559.28],
      },
    ],
  });
  assert.equal(explicitRewrite.storyFlowStatus, 'verified-structural-chain');
});
