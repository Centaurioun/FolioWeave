import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  inspectIdmlBuffer,
  resolveCanonicalSpreadEntries,
} from '../packages/idml-core/src/index.ts';
import { composeMultiFrameIdmlPackage } from '../packages/idml-core/src/composer/multi-frame.ts';

function buildMinimalSpreadXml(spreadId: string, pageId: string, pageName: string, storyId: string, frameId: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="1" FlattenerOverride="Default">
    <Page Self="${pageId}" Name="${pageName}" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="${frameId}" ParentStory="${storyId}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemTransform="1 0 0 1 0 0">
      <Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>
        <PathPointType Anchor="40 40"/><PathPointType Anchor="500 40"/><PathPointType Anchor="500 700"/><PathPointType Anchor="40 700"/>
      </PathPointArray></GeometryPathType></PathGeometry></Properties>
    </TextFrame>
  </Spread>
</idPkg:Spread>`;
}

function buildStoryXml(storyId: string, text: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${storyId}" StoryTitle="${storyId}">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>${text}</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;
}

async function buildOutOfOrderSpreadsIdml(options: { includeUndeclaredSpread?: boolean; duplicateSpreadRef?: boolean } = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });

  // Deliberately add Spread_10 before Spread_2 in ZIP order
  zip.file('Spreads/Spread_10.xml', buildMinimalSpreadXml('u10', 'p10', '2', 'story_2', 'tf_2'));
  zip.file('Spreads/Spread_2.xml', buildMinimalSpreadXml('u2', 'p2', '1', 'story_1', 'tf_1'));
  if (options.includeUndeclaredSpread) {
    zip.file('Spreads/Spread_undeclared.xml', buildMinimalSpreadXml('u_undeclared', 'p_undeclared', '99', 'story_undeclared', 'tf_undeclared'));
  }

  zip.file('Stories/Story_story_1.xml', buildStoryXml('story_1', 'Birinci sayfa öyküsü'));
  zip.file('Stories/Story_story_2.xml', buildStoryXml('story_2', 'İkinci sayfa öyküsü'));
  if (options.includeUndeclaredSpread) {
    zip.file('Stories/Story_story_undeclared.xml', buildStoryXml('story_undeclared', 'Bildirilmemiş spread öyküsü'));
  }

  zip.file('Resources/Styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="di">
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin"/>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="dc">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="[No character style]"/>
  </RootCharacterStyleGroup>
</idPkg:Styles>`);

  const duplicateRef = options.duplicateSpreadRef ? '<idPkg:Spread src="Spreads/Spread_2.xml"/>' : '';
  zip.file('designmap.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <Layer Self="layer1" Name="Layer 1" Visible="true"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_2.xml"/>
  <idPkg:Spread src="Spreads/Spread_10.xml"/>
  ${duplicateRef}
  <idPkg:Story src="Stories/Story_story_1.xml"/>
  <idPkg:Story src="Stories/Story_story_2.xml"/>
</Document>`);

  return zip.generateAsync({ type: 'nodebuffer' });
}

test('resolveCanonicalSpreadEntries orders spreads by designmap.xml declaration, deduplicates, and separates undeclared spreads', () => {
  const result = resolveCanonicalSpreadEntries(
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml', 'Spreads/Spread_2.xml'],
    ['MasterSpreads/Master_A.xml'],
    [
      { path: 'Spreads/Spread_10.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'Spreads/Spread_2.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'Spreads/Spread_ghost.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'MasterSpreads/Master_A.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'master-spread' },
    ],
  );

  assert.deepEqual(
    result.spreadEntries.map((e) => e.path),
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml', 'MasterSpreads/Master_A.xml'],
  );
  assert.deepEqual(
    result.undeclaredSpreadEntries.map((e) => e.path),
    ['Spreads/Spread_ghost.xml'],
  );
});

test('inspectIdmlBuffer preserves canonical designmap.xml spread order (Spread_2 before Spread_10) and emits UNDECLARED_SPREAD_ENTRY warning', async () => {
  const idmlWithUndeclared = await buildOutOfOrderSpreadsIdml({
    includeUndeclaredSpread: true,
    duplicateSpreadRef: true,
  });
  const report = await inspectIdmlBuffer(idmlWithUndeclared, {
    fileId: 'canonical-order-test',
    fileName: 'canonical-order.idml',
    isSampleData: true,
  });

  assert.deepEqual(
    report.spreads.map((s) => s.filePath),
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml'],
  );
  assert.deepEqual(
    report.spreads.flatMap((s) => s.pages.map((p) => p.name)),
    ['1', '2'],
  );
  const undeclaredWarning = report.findings.find((f) => f.code === 'UNDECLARED_SPREAD_ENTRY');
  assert.ok(undeclaredWarning, 'Expected UNDECLARED_SPREAD_ENTRY warning');
  assert.equal(undeclaredWarning.severity, 'warning');
  assert.equal(undeclaredWarning.filePath, 'Spreads/Spread_undeclared.xml');

  const ghostStory = report.stories.find((s) => s.storyId === 'story_undeclared');
  assert.ok(ghostStory);
  assert.equal(ghostStory.isActive, false);
});

test('composeMultiFrameIdmlPackage refuses targeting a spread omitted from designmap.xml', async () => {
  const idmlWithUndeclared = await buildOutOfOrderSpreadsIdml({ includeUndeclaredSpread: true });
  await assert.rejects(
    () =>
      composeMultiFrameIdmlPackage({
        source: idmlWithUndeclared,
        storyId: 'story_1',
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        paragraphs: ['Güncellenmiş paragraf'],
        frames: [
          {
            frameId: 'tf_1',
            spreadId: 'u2',
            pageId: 'p2',
            geometricBounds: [40, 40, 700, 500],
          },
          {
            frameId: 'tf_undeclared_target',
            spreadId: 'undeclared',
            pageId: 'p_undeclared',
            geometricBounds: [40, 40, 700, 500],
          },
        ],
      }),
    /not registered via <idPkg:Spread src="\.\.\."\/> in designmap\.xml/,
  );
});
