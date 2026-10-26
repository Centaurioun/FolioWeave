import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

test('minimal-valid synthetic IDML resolves every page master to a packaged master spread', async () => {
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(bytes);
  const designmapEntry = zip.file('designmap.xml');
  const spreadEntry = zip.file('Spreads/Spread_u101.xml');
  assert.ok(designmapEntry);
  assert.ok(spreadEntry);

  const designmap = await designmapEntry.async('string');
  const spread = await spreadEntry.async('string');
  const containerEntry = zip.file('META-INF/container.xml');
  assert.ok(containerEntry);
  const container = await containerEntry.async('string');
  assert.match(container, /<rootfile\b[^>]*full-path="designmap\.xml"/);

  const partReferences = [...designmap.matchAll(/<idPkg:[^>]+\bsrc="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(partReferences.length > 0, 'designmap should reference document parts');
  for (const sourcePath of partReferences) {
    assert.ok(zip.file(sourcePath), `designmap part reference must resolve: ${sourcePath}`);
  }

  const appliedMasterIds = [...spread.matchAll(/<Page\b[^>]*\bAppliedMaster="([^"]+)"/g)].map((match) => match[1]);
  const masterReferences = [...designmap.matchAll(/<idPkg:MasterSpread\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);

  assert.ok(appliedMasterIds.length > 0, 'fixture should exercise a page/master relationship');
  assert.ok(masterReferences.length > 0, 'designmap should reference the master-spread part');
  for (const sourcePath of masterReferences) {
    assert.ok(zip.file(sourcePath), `designmap master reference must resolve: ${sourcePath}`);
  }
  const masterParts = await Promise.all(masterReferences.map(async (sourcePath) => zip.file(sourcePath)!.async('string')));
  const packagedMasterIds = masterParts.flatMap((xml) => [...xml.matchAll(/<MasterSpread\b[^>]*\bSelf="([^"]+)"/g)].map((match) => match[1]));
  for (const appliedMasterId of appliedMasterIds) {
    assert.ok(packagedMasterIds.includes(appliedMasterId), `page AppliedMaster must resolve: ${appliedMasterId}`);
  }
});

test('minimal-valid synthetic IDML places an uncompressed mimetype entry first', async () => {
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'archive must begin with a ZIP local-file header');
  const compressionMethod = bytes.readUInt16LE(8);
  const fileNameLength = bytes.readUInt16LE(26);
  const extraFieldLength = bytes.readUInt16LE(28);
  const fileNameOffset = 30;
  const contentOffset = fileNameOffset + fileNameLength + extraFieldLength;
  const uncompressedSize = bytes.readUInt32LE(22);
  assert.equal(bytes.toString('utf8', fileNameOffset, fileNameOffset + fileNameLength), 'mimetype');
  assert.equal(compressionMethod, 0, 'mimetype must use ZIP STORE compression');
  assert.equal(bytes.toString('utf8', contentOffset, contentOffset + uncompressedSize), 'application/vnd.adobe.indesign-idml-package');
});

test('minimal-valid synthetic IDML includes the Adobe IDML package aid processing instruction', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const designmapEntry = zip.file('designmap.xml');
  assert.ok(designmapEntry);

  const designmap = await designmapEntry.async('string');
  assert.ok(
    designmap.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>\n'),
    'designmap must place the exact Adobe aid processing instruction after the XML declaration',
  );
});

test('minimal-valid synthetic IDML declares every character style applied by its story', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const storyEntry = zip.file('Stories/Story_u201.xml');
  const stylesEntry = zip.file('Resources/Styles.xml');
  assert.ok(storyEntry);
  assert.ok(stylesEntry);

  const story = await storyEntry.async('string');
  const styles = await stylesEntry.async('string');
  const appliedStyleIds = [...story.matchAll(/\bAppliedCharacterStyle="([^"]+)"/g)].map((match) => match[1]);
  const declaredStyleIds = [...styles.matchAll(/<CharacterStyle\b[^>]*\bSelf="([^"]+)"/g)].map((match) => match[1]);
  for (const styleId of appliedStyleIds) {
    assert.ok(declaredStyleIds.includes(styleId), `AppliedCharacterStyle must resolve: ${styleId}`);
  }
});

test('minimal-valid synthetic IDML declares a face record for every applied font family', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const stylesEntry = zip.file('Resources/Styles.xml');
  const fontsEntry = zip.file('Resources/Fonts.xml');
  assert.ok(stylesEntry);
  assert.ok(fontsEntry);

  const styles = await stylesEntry.async('string');
  const fonts = await fontsEntry.async('string');
  const appliedFamilies = [...styles.matchAll(/<AppliedFont\b[^>]*>([^<]+)<\/AppliedFont>/g)].map((match) => match[1]);
  const declaredFamilies = [...fonts.matchAll(/<FontFamily\b([^>]*)>([\s\S]*?)<\/FontFamily>/g)];
  for (const family of appliedFamilies) {
    const familyElement = declaredFamilies.find(([_, attributes]) => attributes.includes(`Name="${family}"`));
    assert.ok(familyElement, `Fonts.xml must declare a face record for applied family ${family}`);
    const familySelf = familyElement[1].match(/\bSelf="([^"]+)"/)?.[1];
    const fontTags = [...familyElement[2].matchAll(/<Font\b([^>]*)\/?\s*>/g)];
    assert.ok(fontTags.length > 0, `Fonts.xml must declare a face for applied family ${family}`);
    for (const [, attributes] of fontTags) {
      const fontFamilyReference = attributes.match(/\bFontFamily="([^"]+)"/)?.[1];
      assert.equal(fontFamilyReference, familySelf, `Font.FontFamily must reference containing FontFamily Self for ${family}`);
      for (const required of ['Self', 'FontFamily', 'FontStyleName', 'FontStyleNameNative', 'FontType', 'FullName', 'FullNameNative', 'Name', 'PlatformName', 'PostScriptName', 'Status', 'Version', 'WritingScript']) {
        assert.match(attributes, new RegExp(`\\b${required}="[^"]+"`), `Font must include required ${required} for ${family}`);
      }
      assert.match(attributes, /\bFontType="(?:Type1|TrueType|CID|ATC|Bitmap|OCF|OpenTypeCFF|OpenTypeCID|OpenTypeTT|Unknown)"/);
      assert.match(attributes, /\bStatus="(?:Installed|NotAvailable|Fauxed|Substituted|Unknown)"/);
      assert.match(attributes, /\bWritingScript="\d+"/);
    }
  }
});

test('minimal-valid synthetic IDML resolves its story, paragraph, object-style and external-link references', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const spreadEntry = zip.file('Spreads/Spread_u101.xml');
  const storyEntry = zip.file('Stories/Story_u201.xml');
  const stylesEntry = zip.file('Resources/Styles.xml');
  assert.ok(spreadEntry);
  assert.ok(storyEntry);
  assert.ok(stylesEntry);

  const spread = await spreadEntry.async('string');
  const story = await storyEntry.async('string');
  const styles = await stylesEntry.async('string');
  const storyId = story.match(/<Story\b[^>]*\bSelf="([^"]+)"/)?.[1];
  const parentStoryIds = [...spread.matchAll(/<TextFrame\b[^>]*\bParentStory="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(storyId);
  assert.ok(parentStoryIds.includes(storyId), `TextFrame ParentStory must resolve: ${storyId}`);

  for (const styleId of [...story.matchAll(/<ParagraphStyleRange\b[^>]*\bAppliedParagraphStyle="([^"]+)"/g)].map((match) => match[1])) {
    assert.match(styles, new RegExp(`<ParagraphStyle\\b[^>]*\\bSelf="${styleId}"`), `AppliedParagraphStyle must resolve: ${styleId}`);
  }
  for (const styleId of [...spread.matchAll(/<TextFrame\b[^>]*\bAppliedObjectStyle="([^"]+)"/g)].map((match) => match[1])) {
    assert.match(styles, new RegExp(`<ObjectStyle\\b[^>]*\\bSelf="${styleId}"`), `AppliedObjectStyle must resolve: ${styleId}`);
  }

  const linkUri = spread.match(/<Link\b[^>]*\bLinkResourceURI="([^"]+)"/)?.[1];
  assert.ok(linkUri);
  assert.match(linkUri, /^file:\//, 'external links must use an absolute file URI');
  assert.equal(zip.file('Links/kent_hafizasi_portre.tif'), null, 'linked assets are external to the IDML package');
});

test('minimal-valid synthetic IDML resolves each page item layer to a designmap layer', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const designmapEntry = zip.file('designmap.xml');
  const spreadEntry = zip.file('Spreads/Spread_u101.xml');
  assert.ok(designmapEntry);
  assert.ok(spreadEntry);

  const designmap = await designmapEntry.async('string');
  const spread = await spreadEntry.async('string');
  const layerIds = [...designmap.matchAll(/<Layer\b[^>]*\bSelf="([^"]+)"/g)].map((match) => match[1]);
  const pageItems = [...spread.matchAll(/<(?:TextFrame|Rectangle|Oval|Polygon|GraphicLine|Group)\b([^>]*)>/g)];
  assert.ok(layerIds.length > 0, 'designmap must declare a document layer');
  assert.ok(pageItems.length > 0, 'spread must exercise page-item layer references');
  for (const [, attributes] of pageItems) {
    const itemLayer = attributes.match(/\bItemLayer="([^"]+)"/)?.[1];
    assert.ok(itemLayer, 'every page item in the fixture must name its layer');
    assert.ok(layerIds.includes(itemLayer), `page item ItemLayer must resolve to a designmap Layer Self: ${itemLayer}`);
  }
});
