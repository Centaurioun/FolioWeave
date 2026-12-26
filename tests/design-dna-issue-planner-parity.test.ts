import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTypographyHierarchy } from '../packages/design-dna/src/extractor/typography.ts';
import { deriveArchetypesFromIdml } from '../packages/issue-planner/src/index.ts';
import {
  SCHEMA_VERSION,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IdmlTextFrameRecord,
} from '../packages/contracts/src/index.ts';

const SHARED_STYLE_FIXTURE: ReadonlyArray<{
  styleName: string;
  designDnaRole: string;
  issuePlannerSlot: string;
}> = [
  // Required Turkish editorial fixture
  { styleName: 'Başlık', designDnaRole: 'headline', issuePlannerSlot: 'headline' },
  { styleName: 'Altbaşlık', designDnaRole: 'subtitle', issuePlannerSlot: 'subtitle' },
  { styleName: 'Ara Başlık', designDnaRole: 'heading', issuePlannerSlot: 'heading' },
  { styleName: 'Resim Altı', designDnaRole: 'caption', issuePlannerSlot: 'caption' },
  { styleName: 'Alıntı', designDnaRole: 'pullquote', issuePlannerSlot: 'pullQuote' },
  { styleName: 'Yazar', designDnaRole: 'byline', issuePlannerSlot: 'byline' },
  { styleName: 'Dipnot', designDnaRole: 'footnote', issuePlannerSlot: 'footnote' },
  { styleName: 'Gövde', designDnaRole: 'body', issuePlannerSlot: 'body' },
  // Uppercase tr-TR & NFD Unicode canonicalization variants
  { styleName: 'BAŞLIK', designDnaRole: 'headline', issuePlannerSlot: 'headline' },
  { styleName: 'ALTBAŞLIK', designDnaRole: 'subtitle', issuePlannerSlot: 'subtitle' },
  { styleName: 'ARA BAŞLIK', designDnaRole: 'heading', issuePlannerSlot: 'heading' },
  { styleName: 'RESİM ALTI', designDnaRole: 'caption', issuePlannerSlot: 'caption' },
  { styleName: 'DİPNOT', designDnaRole: 'footnote', issuePlannerSlot: 'footnote' },
  { styleName: 'Bas\u0327l\u0131k', designDnaRole: 'headline', issuePlannerSlot: 'headline' },
  { styleName: 'Altbas\u0327l\u0131k', designDnaRole: 'subtitle', issuePlannerSlot: 'subtitle' },
  // English editorial fixture
  { styleName: 'Headline', designDnaRole: 'headline', issuePlannerSlot: 'headline' },
  { styleName: 'Subhead', designDnaRole: 'subtitle', issuePlannerSlot: 'subtitle' },
  { styleName: 'Subtitle', designDnaRole: 'subtitle', issuePlannerSlot: 'subtitle' },
  { styleName: 'Section Heading', designDnaRole: 'heading', issuePlannerSlot: 'heading' },
  { styleName: 'Caption', designDnaRole: 'caption', issuePlannerSlot: 'caption' },
  { styleName: 'Pullquote', designDnaRole: 'pullquote', issuePlannerSlot: 'pullQuote' },
  { styleName: 'Byline', designDnaRole: 'byline', issuePlannerSlot: 'byline' },
  { styleName: 'Footnote', designDnaRole: 'footnote', issuePlannerSlot: 'footnote' },
  { styleName: 'Body', designDnaRole: 'body', issuePlannerSlot: 'body' },
];

function buildSingleStyleReport(styleName: string): IdmlInspectionReport {
  const story: IdmlStoryRecord = {
    storyId: 'story-1',
    filePath: 'Stories/Story_1.xml',
    characterCount: 300,
    wordCount: 50,
    paragraphCount: 2,
    sampleExcerpt: 'Örnek',
    appliedParagraphStyles: [styleName],
    appliedCharacterStyles: [],
    referencedByFrameIds: ['frame-1'],
    referencedOnSpreadIds: ['spread-1'],
    referencedByMasterFrameIds: [],
    referencedOnMasterSpreadIds: [],
    isActive: true,
    storyContext: 'document-active',
    editSafety: 'safe-editable',
    unsupportedConstructs: [],
  };
  const frame: IdmlTextFrameRecord = {
    frameId: 'frame-1',
    spreadId: 'spread-1',
    spreadType: 'document-spread',
    isVisible: true,
    pageId: 'page-1',
    pageName: '1',
    parentStoryId: 'story-1',
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact',
    bounds: { top: 20, left: 20, bottom: 200, right: 200 },
    columnCount: 2,
  };
  const style: IdmlStyleRecord = {
    styleId: styleName,
    name: styleName,
    kind: 'paragraph',
    basedOn: null,
    fontFamily: 'Minion Pro',
    pointSize: 10,
    leading: '14pt',
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'parity-file',
    fileName: 'parity.idml',
    sha256: 'a'.repeat(64),
    documentFingerprint: 'fp-parity',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    isSampleData: true,
    warnings: [],
    spreads: [
      {
        spreadId: 'spread-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          { pageId: 'page-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
          { pageId: 'page-2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 595, bottom: 842, right: 1190 } },
        ],
        textFrameIds: ['frame-1'],
        imageFrameIds: [],
      },
    ],
    stories: [story],
    styles: [style],
    textFrames: [frame],
    imageFrames: [],
  } as unknown as IdmlInspectionReport;
}

test('Parity: design-dna extractTypographyHierarchy and issue-planner deriveArchetypesFromIdml agree on Turkish and English editorial style names', () => {
  for (const fixture of SHARED_STYLE_FIXTURE) {
    const report = buildSingleStyleReport(fixture.styleName);
    const dna = extractTypographyHierarchy(report.stories, report.styles, report.textFrames);
    const [plannerArchetype] = deriveArchetypesFromIdml(report);

    assert.equal(
      dna.detectedRoles[0]?.role,
      fixture.designDnaRole,
      `design-dna misclassified "${fixture.styleName}"`
    );
    assert.deepEqual(
      plannerArchetype.expectedSlots,
      [fixture.issuePlannerSlot],
      `issue-planner misclassified "${fixture.styleName}"`
    );
    assert.equal(
      dna.detectedRoles[0]?.role.toLowerCase(),
      plannerArchetype.expectedSlots[0]?.toLowerCase(),
      `Parity mismatch between design-dna and issue-planner for "${fixture.styleName}"`
    );
  }
});

test('deriveArchetypesFromIdml retains body slot alongside other roles and infers contentRole conservatively', () => {
  const report = buildSingleStyleReport('Başlık');
  report.stories[0].appliedParagraphStyles = ['Başlık', 'Altbaşlık', 'Ara Başlık', 'Gövde'];

  const [spreadArchetype] = deriveArchetypesFromIdml(report);
  assert.ok(spreadArchetype.expectedSlots.includes('headline'));
  assert.ok(spreadArchetype.expectedSlots.includes('subtitle'));
  assert.ok(spreadArchetype.expectedSlots.includes('heading'));
  assert.ok(spreadArchetype.expectedSlots.includes('body'), 'Body slot must be included whenever body-role or unmatched text exists');
  assert.equal(spreadArchetype.contentRole, 'essay', '2-page body spread should infer essay rather than hardcoded other');

  // Single-page body spread infers column
  const singlePageReport = buildSingleStyleReport('Gövde');
  singlePageReport.spreads[0].pages = [singlePageReport.spreads[0].pages[0]];
  singlePageReport.spreads[0].pageCount = 1;
  const [singlePageArchetype] = deriveArchetypesFromIdml(singlePageReport);
  assert.equal(singlePageArchetype.contentRole, 'column');
});
