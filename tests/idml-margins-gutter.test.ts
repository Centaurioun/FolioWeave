import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { IdmlInspectionReportSchema } from '../packages/contracts/src/index.ts';

async function buildIdmlWithPageAndFrameXml(options: {
  pagesXml: string;
  textFramesXml: string;
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="designmap.xml" media-type="text/xml"/></rootfiles>
</container>`
  );
  zip.file(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u100.xml"/>
  <idPkg:Story src="Stories/Story_u200.xml"/>
</Document>`
  );
  zip.file(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_ps">
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Gövde Metin" PointSize="10">
      <Properties><AppliedFont type="string">Source Serif 4</AppliedFont><Leading type="unit">14</Leading></Properties>
    </ParagraphStyle>
  </RootParagraphStyleGroup>
</idPkg:Styles>`
  );
  zip.file(
    'Spreads/Spread_u100.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u100" PageCount="2">
    ${options.pagesXml}
    ${options.textFramesXml}
  </Spread>
</idPkg:Spread>`
  );
  zip.file(
    'Stories/Story_u200.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u200">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Örnek dergi gövde metni.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('idml-core parses single-sided Left/Right MarginPreference and TextColumnGutter', async () => {
  const buf = await buildIdmlWithPageAndFrameXml({
    pagesXml: `
      <Page Self="u101" Name="1" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0">
        <MarginPreference Top="36" Bottom="48" Left="54" Right="42" ColumnCount="2" ColumnGutter="12"/>
      </Page>
    `,
    textFramesXml: `
      <TextFrame Self="u301" ParentStory="u200" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="36 54 793.89 553.28" ItemTransform="1 0 0 1 0 0">
        <TextFramePreference TextColumnCount="2" TextColumnGutter="12.5"/>
      </TextFrame>
    `,
  });

  const report = await inspectIdmlBuffer(buf, { fileId: 'single-sided', fileName: 'single-sided.idml' });
  const validated = IdmlInspectionReportSchema.parse(report);
  const page = validated.spreads[0]!.pages[0]!;
  assert.deepEqual(page.marginsPt, { top: 36, bottom: 48, inside: 54, outside: 42 });

  const frame = validated.textFrames[0]!;
  assert.equal(frame.columnCount, 2);
  assert.equal(frame.columnGutterPt, 12.5);
});

test('idml-core parses facing-page Inside/Outside MarginPreference and zero TextColumnGutter', async () => {
  const buf = await buildIdmlWithPageAndFrameXml({
    pagesXml: `
      <Page Self="u101" Name="2" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0">
        <MarginPreference Top="40" Bottom="50" Inside="60" Outside="36"/>
      </Page>
      <Page Self="u102" Name="3" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0">
        <MarginPreference Top="40" Bottom="50" Inside="60" Outside="36"/>
      </Page>
    `,
    textFramesXml: `
      <TextFrame Self="u301" ParentStory="u200" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="40 60 791.89 559.28" ItemTransform="1 0 0 1 0 0">
        <TextFramePreference TextColumnCount="3" TextColumnGutter="0"/>
      </TextFrame>
    `,
  });

  const report = await inspectIdmlBuffer(buf, { fileId: 'facing-pages', fileName: 'facing-pages.idml' });
  assert.equal(report.spreads[0]!.pages.length, 2);
  for (const page of report.spreads[0]!.pages) {
    assert.deepEqual(page.marginsPt, { top: 40, bottom: 50, inside: 60, outside: 36 });
  }
  assert.equal(report.textFrames[0]!.columnCount, 3);
  assert.equal(report.textFrames[0]!.columnGutterPt, 0);
});

test('idml-core returns null marginsPt and columnGutterPt when attributes are absent or invalid', async () => {
  const buf = await buildIdmlWithPageAndFrameXml({
    pagesXml: `
      <Page Self="u101" Name="1" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
      <Page Self="u102" Name="2" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 595.28 0">
        <MarginPreference Top="36" Bottom="-5" Left="42" Right="36"/>
      </Page>
    `,
    textFramesXml: `
      <TextFrame Self="u301" ParentStory="u200" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="36 42 793.89 553.28" ItemTransform="1 0 0 1 0 0">
        <TextFramePreference TextColumnCount="2"/>
      </TextFrame>
    `,
  });

  const report = await inspectIdmlBuffer(buf, { fileId: 'missing-attrs', fileName: 'missing-attrs.idml' });
  assert.equal(report.spreads[0]!.pages[0]!.marginsPt, null);
  assert.equal(report.spreads[0]!.pages[1]!.marginsPt, null);
  assert.equal(report.textFrames[0]!.columnGutterPt, null);
});
