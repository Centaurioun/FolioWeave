import { realpath, writeFile } from 'node:fs/promises';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.ts';

export function buildValidTwoPagePdfBuffer(options: { includeUnembeddedFont?: boolean } = {}): Buffer {
  const fontDict = options.includeUnembeddedFont ? ' /Font << /F1 7 0 R >>' : '';
  const contentStream = options.includeUnembeddedFont
    ? 'BT /F1 12 Tf 20 100 Td (Proof Page) Tj ET'
    : '0 0 0 rg 10 10 50 50 re f';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources <<${fontDict} >> /Contents 5 0 R >>\nendobj\n`,
    `4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources <<${fontDict} >> /Contents 6 0 R >>\nendobj\n`,
    `5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    `6 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];
  if (options.includeUnembeddedFont) {
    objects.push('7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += obj;
  }
  const xrefStart = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

function wrapMockResult(parsedResult: Record<string, unknown>) {
  return {
    ok: true,
    stdout: '{}',
    stderr: '',
    durationMs: 5,
    resultJson: JSON.stringify(parsedResult),
    paramsPath: '/tmp/params.json',
    resultPath: '/tmp/result.json',
    bootstrapPath: '/tmp/bootstrap.jsx',
    heartbeatPath: '/tmp/heartbeat.json',
    parsedResult,
  };
}

function buildComposedInspectionPayload(docId: string, filePath: string | null) {
  return {
    ok: true,
    operation: 'inspect-composed-document',
    capturedAt: new Date().toISOString(),
    document: {
      id: docId,
      name: 'mock.indd',
      fullName: filePath,
      filePath,
      saved: Boolean(filePath),
      modified: false,
      pageCount: 2,
      spreadCount: 1,
      storyCount: 1,
      textFrameCount: 1,
      horizontalUnits: 'POINTS',
      verticalUnits: 'POINTS',
    },
    spreads: [{ id: 'sp-1', index: 0, pageIds: ['pg-1', 'pg-2'] }],
    pages: [
      { id: 'pg-1', index: 0, name: '1', spreadId: 'sp-1', bounds: [0, 0, 792, 612] },
      { id: 'pg-2', index: 1, name: '2', spreadId: 'sp-1', bounds: [0, 0, 792, 612] },
    ],
    textFrames: [
      {
        id: 'tf-1',
        name: null,
        storyId: 'st-1',
        pageId: 'pg-1',
        spreadId: 'sp-1',
        bounds: [36, 36, 720, 540],
        visible: true,
        previousFrameId: null,
        nextFrameId: null,
        overset: false,
        lineCount: 10,
        columnCount: 1,
        characterCount: 40,
        contentsPreview: 'Article',
      },
    ],
    stories: [
      {
        id: 'st-1',
        index: 0,
        name: 'st-1',
        context: 'document-active',
        frameIds: ['tf-1'],
        containerFrameIds: ['tf-1'],
        overset: false,
        characterCount: 40,
        paragraphCount: 2,
        paragraphs: [
          { index: 0, styleName: 'Body', fontName: 'Minion Pro', pointSize: 11, leading: 14, textLength: 20 },
          { index: 1, styleName: 'Body', fontName: 'Minion Pro', pointSize: 11, leading: 14, textLength: 20 },
        ],
        contents: 'Paragraph 1\rParagraph 2',
      },
    ],
    fonts: [
      {
        name: 'Minion Pro\tRegular',
        fontFamily: 'Minion Pro',
        postScriptName: 'MinionPro-Regular',
        status: 'installed',
        rawStatus: 'INSTALLED',
        rangeUse: { installed: 2, documentLocal: 0, unavailable: 0 },
      },
    ],
    linkSummary: { roots: { inside: 0, outside: 0, unresolved: 0 }, total: 0, normal: 0, embedded: 0, missing: 0, modified: 0, unknown: 0 },
    graphicMeasurements: [],
    preflightSummary: { hasOverset: false, oversetStoryIds: [], oversetFrameIds: [], hasMissingFonts: false, missingFonts: [] },
  };
}

export function createMockNativeRunner(): AppleEventScriptRunner {
  const operations: Record<string, (params: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
    'open-target-document': async (p) => ({
      ok: true,
      documentId: 42,
      filePath: await realpath(String(p.filePath)),
      saved: true,
      modified: false,
    }),
    'close-target-document': async () => ({ ok: true, closed: true }),
    'compose-multi-article': async (p) => {
      const articles = p.articles as Array<{ articleId: string; targetStoryId: string }>;
      return {
        ok: true,
        operation: 'compose-multi-article',
        documentId: String(p.expectedNativeDocumentId ?? 42),
        storyChecks: articles.map((a) => ({
          storyId: a.targetStoryId,
          isActiveVisible: true,
          storyContext: 'document-active',
          visibleFrameCount: 1,
          frameIds: ['tf-1'],
          checkStatus: 'verified-active',
        })),
        composedArticles: articles.map((a) => ({
          articleId: a.articleId,
          storyId: a.targetStoryId,
          placedBlockCount: 2,
          paragraphCount: 2,
          characterCount: 40,
          overflows: false,
        })),
        pageCount: 2,
        spreadCount: 1,
        createdPageCount: 0,
        createdFrameCount: 0,
        oversetStoryIds: [],
      };
    },
    'verify-reopened-article-stories': async (params) => ({
      ok: true,
      operation: 'verify-reopened-article-stories',
      documentId: String(params.expectedNativeDocumentId),
      verified: (params.articles as unknown[]).length,
    }),
    'adjust-story-fit': async (p) => ({
      ok: true,
      operation: 'adjust-story-fit',
      documentId: String(p.expectedNativeDocumentId ?? 42),
      rolledBack: false,
      adjustments: (p.targets as Array<{ storyId: string; position?: number }>).map((target, idx) => ({
        adjustmentId: `adj-${idx + 1}`,
        articlePosition: target.position ?? idx + 1,
        strategy: 'tracking',
        appliedValue: '-5',
        attempts: 1,
        oversetBefore: false,
        oversetAfter: false,
        rolledBack: false,
      })),
    }),
    'inspect-composed-document': async (p) =>
      buildComposedInspectionPayload(String(p.expectedNativeDocumentId ?? 42), (p.expectedPath as string | null) ?? null),
    'update-toc-and-folios': async (p) => ({
      ok: true,
      operation: 'update-toc-and-folios',
      documentId: String(p.expectedNativeDocumentId ?? 42),
      converged: true,
      iterations: 1,
      maxIterations: 3,
      tocEntriesCount: 1,
      articleStarts: (p.articleStoryIds as string[] | undefined)?.map(storyId => ({ storyId, pageIndex: 0, pageLabel: '1' })),
      tocEntries: ['Article 1 .... 1'],
      pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 1 }],
      mismatchedFolios: [],
      blankUnexpectedPages: [],
    }),
    'save-indd-derivative': async (p) => {
      await writeFile(String(p.destinationPath), Buffer.from('SYNTHETIC-INDD-DERIVATIVE'));
      return { ok: true, saved: true, modified: false, capturedAt: new Date().toISOString() };
    },
    'export-pdf-proof': async (p) => {
      await writeFile(String(p.destinationPath), buildValidTwoPagePdfBuffer());
      return {
        ok: true,
        pdfExportPreset: '[High Quality Print]',
        documentId: String(p.expectedNativeDocumentId), outputPath: p.destinationPath,
        ...(p.prepareRevision ? { continuation: {
          ok: true, operation: 'open-target-document', saved: true, modified: false,
          documentId: String(p.expectedNativeDocumentId), filePath: p.expectedPath, pageCount: 2,
        } } : {}),
        pageCount: 2,
        preflightSummary: {
          hasOverset: false,
          oversetStoryIds: [],
          oversetFrameIds: [],
          unmeasurableOversetStoryIds: [],
          unmeasurableOversetFrameIds: [],
          hasMissingFonts: false,
          missingFonts: [],
        },
        capturedAt: new Date().toISOString(),
      };
    },
  };
  return async ({ params }) => {
    const handler = operations[String(params.operation)];
    if (!handler) throw new Error(`UNEXPECTED_MOCK_OPERATION:${String(params.operation)}`);
    return wrapMockResult(await handler(params));
  };
}
