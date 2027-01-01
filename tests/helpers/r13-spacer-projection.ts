import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  projectDocxLedgerParagraphs,
} from '../../packages/docx-core/src/index.ts';
import { buildTurkishMultiPageSyntheticPair } from '../../packages/fixtures/src/index.ts';
import { composeMultiFrameIdmlFromOverflowLayout } from '../../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import {
  verifyComposedNativeTypographyAndFonts,
  verifyNativeStoryTextFidelity,
} from '../../packages/native-bridge/src/composed-idml-verification.ts';
import { DocxPlacementError } from '../../packages/native-bridge/src/story-placement-service.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../../packages/story-flow/src/index.ts';
import { DEFAULT_COMPOSED_STYLE_METRICS } from '../../tools/native-inspector/run-native-publishing-engine.ts';

const BLOCK_ROLE_TO_STYLE: Readonly<Record<string, string>> = {
  headline: 'ParagraphStyle/Baslik_Ana',
  heading: 'ParagraphStyle/Baslik_Ana',
  subtitle: 'ParagraphStyle/Spot_Giris',
  byline: 'ParagraphStyle/Spot_Giris',
  lead: 'ParagraphStyle/Spot_Giris',
};

function resolveComposedParagraphStyleId(role: string): string {
  return BLOCK_ROLE_TO_STYLE[role] ?? 'ParagraphStyle/Govde_Metin';
}

async function injectEmptySpacerParagraphs(docxBuffer: Buffer): Promise<Buffer> {
  const docxZip = await JSZip.loadAsync(docxBuffer);
  const originalDocXml = await docxZip.file('word/document.xml')!.async('string');
  let paragraphCount = 0;
  const injectedDocXml = originalDocXml
    .replace('<w:body>', '<w:body><w:p/>')
    .replace(/<\/w:p>/g, (match) => {
      paragraphCount += 1;
      return paragraphCount % 5 === 0
        ? `${match}<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>`
        : match;
    })
    .replace('<w:sectPr', '<w:p/><w:sectPr');
  docxZip.file('word/document.xml', injectedDocXml);
  return docxZip.generateAsync({ type: 'nodebuffer' });
}

async function solveSpacerOverflowLayout(
  baseIdmlBuffer: Buffer,
  baseIdmlSha256: string,
  flowBlocks: Parameters<typeof solveOverflowLayout>[0]['blocks'],
) {
  const baseReport = await inspectIdmlBuffer(baseIdmlBuffer, {
    fileId: 'r13-spacer-base',
    fileName: 'turkish-multipage-base.idml',
  });
  const initialFrame = baseReport.textFrames.find(
    (frame) => frame.frameId === 'tf_article_1' && frame.parentStoryId === 'u201',
  )!;
  const baseSpread = baseReport.spreads.find((spread) => spread.spreadId === initialFrame.spreadId)!;
  const basePage = baseSpread.pages.find((page) => page.pageId === initialFrame.pageId)!;
  const frameWidthPt = Number((initialFrame.bounds!.right - initialFrame.bounds!.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds!.bottom - initialFrame.bounds!.top).toFixed(4));
  const pageWidthPt = Number((basePage.rawBounds!.right - basePage.rawBounds!.left).toFixed(4));
  const pageHeightPt = Number((basePage.rawBounds!.bottom - basePage.rawBounds!.top).toFixed(4));
  const columnCount = initialFrame.columnCount ?? 1;

  return solveOverflowLayout({
    storyId: 'u201',
    blocks: [...flowBlocks],
    initialFrames: [
      {
        frameId: initialFrame.frameId,
        pageIndex: 0,
        pageId: initialFrame.pageId!,
        spreadId: initialFrame.spreadId,
        widthPt: frameWidthPt,
        heightPt: frameHeightPt,
        columnCount,
        columnGutterPt: 0,
        topPt: initialFrame.bounds!.top,
        leftPt: initialFrame.bounds!.left,
        pageBoundsPt: basePage.rawBounds!,
      },
    ],
    typography: {
      ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      fontSizePt: 10,
      leadingPt: 14,
      marginsPt: { top: 56, right: 56, bottom: 56, left: 56 },
      paragraphSpaceAfterPt: 6,
      avgCharWidthRatio: 0.56,
    },
    existingTotalPageCount: baseReport.counts.pages,
    pageBoundsPt: basePage.rawBounds!,
    planRevision: 2,
    sourceDocumentSha256: baseIdmlSha256,
    policy: {
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt,
        pageHeightPt,
        frameWidthPt,
        frameHeightPt,
        columnCount,
        columnGutterPt: 0,
      },
    },
  });
}

export async function buildSpacerMultiPageComposedFixture() {
  const basePair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  const spacerDocxBytes = await injectEmptySpacerParagraphs(basePair.docxBuffer);
  const ledger = await buildDocxContentLedger(spacerDocxBytes, {
    articleId: 'turkish-multipage-spacer',
    sourceFileId: 'fixture-spacer-docx',
    fileName: 'turkish-multipage-spacer.docx',
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);
  assert.ok(projection.omittedEmptyParagraphCount >= 4, 'Expected leading, interleaved, and trailing empty spacers');
  assert.equal(projection.blocks.length, basePair.blocks.length);

  const spacerOverflowLayout = await solveSpacerOverflowLayout(
    basePair.baseIdmlBuffer,
    basePair.baseIdmlSha256,
    projection.flowBlocks,
  );
  assert.equal(spacerOverflowLayout.status, 'fit');
  assert.equal(spacerOverflowLayout.hasOverset, false);
  assert.ok(spacerOverflowLayout.totalPagesUsed >= 2);

  const composed = await composeMultiFrameIdmlFromOverflowLayout(basePair.baseIdmlBuffer, spacerOverflowLayout, {
    expectedStoryId: 'u201',
    expectedSourceTextHash: spacerOverflowLayout.binding.sourceTextHash,
    expectedPlanRevision: 2,
    expectedSourceDocumentSha256: basePair.baseIdmlSha256,
    expectedFrameAssignmentsHash: spacerOverflowLayout.binding.frameAssignmentsHash,
    resolveBlockStyle: (block) => ({
      paragraphStyleId: resolveComposedParagraphStyleId(block.role),
    }),
  });

  const expectedBlocks = projection.blocks.map((block, index) => ({
    text: block.text,
    styleName: composed.extractedParagraphs[index]!.paragraphStyleId || null,
  }));

  return {
    spacerDocxBytes,
    projection,
    spacerOverflowLayout,
    composed,
    expectedBlocks,
  };
}

interface ExpectedBlockEntry {
  text: string;
  styleName: string | null;
}

function buildSyntheticParagraphEntry(block: ExpectedBlockEntry, index: number) {
  const shortStyle = (block.styleName ?? 'ParagraphStyle/Govde_Metin').replace(/^ParagraphStyle\//, '');
  const metric = DEFAULT_COMPOSED_STYLE_METRICS[shortStyle] ?? DEFAULT_COMPOSED_STYLE_METRICS.Govde_Metin!;
  return {
    index,
    styleName: shortStyle,
    fontName: shortStyle === 'Govde_Metin' ? 'Georgia' : 'Arial',
    pointSize: metric.pointSize,
    leading: metric.leading,
    textLength: block.text.length,
  };
}

function buildSyntheticTypographyReport(expectedBlocks: readonly ExpectedBlockEntry[]) {
  const joinedContents = expectedBlocks.map((block) => block.text).join('\r');
  return {
    ok: true as const,
    operation: 'inspect-composed-document' as const,
    capturedAt: new Date().toISOString(),
    document: {
      id: '1',
      name: 'spacer.indd',
      fullName: '/tmp/spacer.indd',
      filePath: '/tmp/spacer.indd',
      saved: true,
      modified: false,
      pageCount: 3,
      spreadCount: 3,
      storyCount: 1,
      textFrameCount: 1,
      horizontalUnits: 'POINTS',
      verticalUnits: 'POINTS',
    },
    spreads: [{ id: 'nspr-1', index: 0, pageIds: ['np-1'] }],
    pages: [{ id: 'np-1', index: 0, name: '1', spreadId: 'nspr-1', bounds: [0, 0, 841.89, 595.28] as [number, number, number, number] }],
    textFrames: [
      {
        id: 'nf-1',
        name: 'tf_article_1',
        storyId: 'ns-1',
        pageId: 'np-1',
        spreadId: 'nspr-1',
        bounds: [56, 56, 785, 539] as [number, number, number, number],
        visible: true,
        previousFrameId: null,
        nextFrameId: null,
        overset: false,
        columnCount: 1,
        characterCount: joinedContents.length,
        contentsPreview: expectedBlocks[0]!.text.slice(0, 64),
      },
    ],
    stories: [
      {
        id: 'ns-1',
        index: 0,
        name: 'u201',
        context: 'document-active' as const,
        frameIds: ['nf-1'],
        containerFrameIds: ['nf-1'],
        overset: false,
        characterCount: joinedContents.length,
        paragraphCount: expectedBlocks.length,
        contents: joinedContents,
        paragraphs: expectedBlocks.map(buildSyntheticParagraphEntry),
      },
    ],
    fonts: [
      { name: 'Georgia', fontFamily: 'Georgia', postScriptName: 'Georgia', status: 'installed' as const, rawStatus: 'INSTALLED' },
      { name: 'Arial', fontFamily: 'Arial', postScriptName: 'ArialMT', status: 'installed' as const, rawStatus: 'INSTALLED' },
    ],
    preflightSummary: {
      hasOverset: false,
      oversetStoryIds: [],
      oversetFrameIds: [],
      hasMissingFonts: false,
      missingFonts: [],
    },
  };
}

export function assertSpacerFidelityAndTypography(expectedBlocks: readonly ExpectedBlockEntry[]): void {
  const joinedContents = expectedBlocks.map((block) => block.text).join('\r');
  const fidelity = verifyNativeStoryTextFidelity({
    expectedBlocks: [...expectedBlocks],
    nativeStoryContents: joinedContents,
  });
  assert.equal(fidelity.ok, true);
  assert.equal(fidelity.paragraphCount, expectedBlocks.length);

  const syntheticTypography = verifyComposedNativeTypographyAndFonts({
    nativeReport: buildSyntheticTypographyReport(expectedBlocks),
    targetNativeStoryId: 'ns-1',
    mappedNativeFrameIds: ['nf-1'],
    expectedBlocks: [...expectedBlocks],
    expectedFontFamilies: ['Georgia', 'Arial'],
    expectedStyleMetrics: DEFAULT_COMPOSED_STYLE_METRICS,
  });
  assert.equal(syntheticTypography.ok, true);
  assert.equal(syntheticTypography.paragraphCount, expectedBlocks.length);

  const tamperedContents = expectedBlocks
    .map((block, idx) => (idx === 0 ? `${block.text} (DEĞİŞTİRİLDİ)` : block.text))
    .join('\r');
  assert.throws(
    () =>
      verifyNativeStoryTextFidelity({
        expectedBlocks: [...expectedBlocks],
        nativeStoryContents: tamperedContents,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'METIN_UYUSMAZLIGI',
  );
}
