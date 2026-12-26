import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  composeIdmlStories,
  composeIdmlStory,
  inspectStoryRichObjectGuards,
  rewriteStoryXml,
} from '../packages/idml-core/src/composer/index.ts';

test('AST rewriter preserves XML declarations, PIs, attributes with >, comments, CDATA, and exact IDML sibling order', () => {
  const sourceXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<!-- comment mentioning <Table/> safely ignored -->
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201" StoryTitle="Kent > Deniz &amp; Hafıza" xmlns:editorial="urn:test" editorial:kind="essay">
    <Properties>
      <Label>
        <KeyValuePair Key="author" Value="Editorial"/>
      </Label>
    </Properties>
    <StoryPreference OpticalMarginAlignment="false" OpticalMarginSize="12" FrameType="TextFrameType"/>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <Properties>
        <Leading type="unit">38</Leading>
      </Properties>
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Properties>
          <AppliedFont type="string">Fraunces</AppliedFont>
        </Properties>
        <Content>Eski &amp; <![CDATA[raw <text>]]> metin</Content>
        <Br/>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Vurgu_Italik">
        <Content>İkinci paragraf</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <InCopyExportOption IncludeGraphicProxies="true" IncludeAllResources="false"/>
  </Story>
</idPkg:Story>`;

  const rewritten = rewriteStoryXml(sourceXml, [
    {
      text: 'Yeni Başlık: Çağdaş & Özgün <Şiir> "1" \'2\'',
      paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
    },
    {
      text: 'Iğdır’da İstanbul\t2026\nsatır sonu 🌿',
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      characterStyleId: 'CharacterStyle/Vurgu_Italik',
    },
  ]);

  assert.ok(rewritten.includes('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'));
  assert.ok(rewritten.includes('<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>'));
  assert.ok(rewritten.includes('StoryTitle="Kent > Deniz &amp; Hafıza"'));
  assert.ok(rewritten.includes('xmlns:editorial="urn:test" editorial:kind="essay"'));

  // Exact sibling order inside <Story>: Properties -> StoryPreference -> ParagraphStyleRange(s) -> InCopyExportOption
  const propertiesPos = rewritten.indexOf('<Properties>');
  const prefPos = rewritten.indexOf('<StoryPreference ');
  const firstParaPos = rewritten.indexOf('<ParagraphStyleRange ');
  const lastParaEndPos = rewritten.lastIndexOf('</ParagraphStyleRange>');
  const inCopyPos = rewritten.indexOf('<InCopyExportOption ');

  assert.ok(propertiesPos > 0);
  assert.ok(propertiesPos < prefPos);
  assert.ok(prefPos < firstParaPos);
  assert.ok(lastParaEndPos < inCopyPos);

  // Deterministic XML escaping & Turkish Unicode + U+2028 line-break mapping
  assert.ok(
    rewritten.includes(
      '<Content>Yeni Başlık: Çağdaş &amp; Özgün &lt;Şiir&gt; &quot;1&quot; &apos;2&apos;</Content>',
    ),
  );
  assert.ok(rewritten.includes('<Content>Iğdır’da İstanbul\t2026\u2028satır sonu 🌿</Content>'));

  // Verify AST round-trip via XMLParser
  const orderedParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
  });
  const parsed = orderedParser.parse(rewritten) as Array<Record<string, unknown>>;
  const pkg = parsed.find((n) => 'idPkg:Story' in n)!;
  const storyWrap = (pkg['idPkg:Story'] as Array<Record<string, unknown>>).find((n) => 'Story' in n)!;
  const storyElementKeys = (storyWrap['Story'] as Array<Record<string, unknown>>)
    .map((n) => Object.keys(n).find((k) => k !== ':@' && k !== '#text' && k !== '__comment'))
    .filter(Boolean);
  assert.deepEqual(storyElementKeys, [
    'Properties',
    'StoryPreference',
    'ParagraphStyleRange',
    'ParagraphStyleRange',
    'InCopyExportOption',
  ]);
});

test('composeIdmlStory preserves Story metadata siblings across full IDML archive round-trip', async () => {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(base);
  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201" StoryTitle="Kent > Bakırköy">
    <Properties><StoryPreference OpticalMarginAlignment="false"/></Properties>
    <InCopyExportOption IncludeGraphicProxies="true"/>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>İlk Metin</Content>
        <Br/>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`,
  );
  const source = await zip.generateAsync({ type: 'nodebuffer' });

  const composed = await composeIdmlStory({
    source,
    storyId: 'u201',
    paragraphs: [
      { text: 'Güncel Başlık & Alt', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'Türkçe gövde: şğüöçı İ', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
  });

  const report = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'ast-out',
    fileName: 'ast-out.idml',
  });
  const story = report.stories.find((s) => s.storyId === 'u201')!;
  assert.equal(story.isActive, true);
  assert.equal(story.editSafety, 'safe-editable');
  assert.equal(story.paragraphCount, 2);

  const outZip = await JSZip.loadAsync(composed.buffer);
  const outXml = await outZip.file('Stories/Story_u201.xml')!.async('string');
  assert.ok(outXml.includes('<Properties><StoryPreference OpticalMarginAlignment="false"/></Properties>'));
  assert.ok(outXml.includes('<InCopyExportOption IncludeGraphicProxies="true"/>'));
  assert.ok(outXml.indexOf('<InCopyExportOption') < outXml.indexOf('<ParagraphStyleRange'));
});

test('strictly rejects DOCTYPE, ENTITY, ELEMENT, ATTLIST declarations fail-closed', async () => {
  const validBody = `<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>Ok</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`;

  for (const malicious of [
    `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${validBody}`,
    `<?xml version="1.0"?><!DOCTYPE Story>${validBody}`,
    `<?xml version="1.0"?><!ENTITY x "y">${validBody}`,
    `<?xml version="1.0"?><!ELEMENT Story ANY>${validBody}`,
    `<?xml version="1.0"?><!ATTLIST Story Self CDATA #IMPLIED>${validBody}`,
  ]) {
    assert.throws(
      () => rewriteStoryXml(malicious, [{ text: 'Safe', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' }]),
      /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i,
    );
  }

  // Also test inside full composeIdmlStory archive
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(base);
  const storyXml = await zip.file('Stories/Story_u201.xml')!.async('string');
  zip.file('Stories/Story_u201.xml', `<!DOCTYPE x [<!ENTITY e "1">]>${storyXml}`);
  const maliciousSource = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () =>
      composeIdmlStory({
        source: maliciousSource,
        storyId: 'u201',
        text: 'Refused',
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      }),
    /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i,
  );
});

test('fails closed on malformed XML, interleaved metadata, and ambiguous Story boundaries', () => {
  assert.throws(
    () =>
      rewriteStoryXml(
        `<idPkg:Story><Story Self="u1"><ParagraphStyleRange><CharacterStyleRange><Content>unclosed`,
        [{ text: 'x', paragraphStyleId: 'P' }],
      ),
    /malformed/i,
  );

  assert.throws(
    () =>
      rewriteStoryXml(
        `<idPkg:Story><Story Self="u1"><ParagraphStyleRange><CharacterStyleRange><Content>bad < text</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`,
        [{ text: 'x', paragraphStyleId: 'P' }],
      ),
    /malformed/i,
  );

  assert.throws(
    () =>
      rewriteStoryXml(
        `<idPkg:Story><Story Self="u1"><ParagraphStyleRange><CharacterStyleRange><Content>A</Content></CharacterStyleRange></ParagraphStyleRange><StoryPreference/><ParagraphStyleRange><CharacterStyleRange><Content>B</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`,
        [{ text: 'x', paragraphStyleId: 'P' }],
      ),
    /interleaved/i,
  );

  assert.throws(
    () =>
      rewriteStoryXml(
        `<idPkg:Story><Story Self="u1"><ParagraphStyleRange><CharacterStyleRange><Content>A</Content></CharacterStyleRange></ParagraphStyleRange></Story><Story Self="u2"><ParagraphStyleRange><CharacterStyleRange><Content>B</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`,
        [{ text: 'x', paragraphStyleId: 'P' }],
      ),
    /ambiguous/i,
  );
});

test('retains strict fail-closed rejection for unsupported rich markup (Table, Footnote, HyperlinkTextSource, TextFrame, TextVariable) and partial multi-run input', async () => {
  const unsupportedFragments = [
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>x</Content></CharacterStyleRange></ParagraphStyleRange><Table><Row><Cell><Content>t</Content></Cell></Row></Table></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>x</Content><Footnote><ParagraphStyleRange><CharacterStyleRange><Content>fn</Content></CharacterStyleRange></ParagraphStyleRange></Footnote></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><HyperlinkTextSource><Content>link</Content></HyperlinkTextSource></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><TextFrame Self="nested_tf"><Properties/></TextFrame></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Rectangle Self="anchored_rect"><AnchoredObjectSetting/></Rectangle></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>x</Content><TextVariable>v</TextVariable></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><Properties><Table/></Properties><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>x</Content></CharacterStyleRange></ParagraphStyleRange></Story>',
    '<Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>x<UnknownInline/></Content></CharacterStyleRange></ParagraphStyleRange></Story>',
  ];

  for (const storyBody of unsupportedFragments) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">${storyBody}</idPkg:Story>`;
    assert.throws(
      () =>
        rewriteStoryXml(xml, [
          { text: 'Should reject', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        ]),
      /unsupported|ambiguous/i,
    );
  }

  // Also reject at full composeIdmlStories archive level when Story has Footnote / Table / HyperlinkTextSource
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  for (const tagSnippet of [
    '<Footnote><ParagraphStyleRange><CharacterStyleRange><Content>dipnot</Content></CharacterStyleRange></ParagraphStyleRange></Footnote>',
    '<HyperlinkTextSource><Content>link</Content></HyperlinkTextSource>',
  ]) {
    const zip = await JSZip.loadAsync(base);
    const storyXml = await zip.file('Stories/Story_u201.xml')!.async('string');
    zip.file('Stories/Story_u201.xml', storyXml.replace('</CharacterStyleRange>', `${tagSnippet}</CharacterStyleRange>`));
    const badSource = await zip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () =>
        composeIdmlStories({
          source: badSource,
          replacements: [
            {
              storyId: 'u201',
              paragraphs: [{ text: 'Refused', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' }],
            },
          ],
        }),
      /not an active editable document Story|unsupported/i,
    );
  }

  // Reject partial multi-run formatting attempts in input paragraph objects
  await assert.rejects(
    () =>
      composeIdmlStory({
        source: base,
        storyId: 'u201',
        paragraphs: [
          {
            text: 'Mixed formatting',
            paragraphStyleId: 'ParagraphStyle/Govde_Metin',
            runs: [{ text: 'Mixed', bold: true }],
          } as unknown as { text: string; paragraphStyleId: string },
        ],
      }),
    /Partial multi-run formatting is not supported/i,
  );
});

test('unified unsupported-tag guard blocks TextVariableInstance, Oval, Polygon, GraphicLine, Group, CrossReferenceSource and rewriteStoryXml emits single-escaped style IDs', () => {
  const newRichTags = [
    '<TextVariableInstance Self="tvi1"/>',
    '<Oval Self="ov1"/>',
    '<Polygon Self="pg1"/>',
    '<GraphicLine Self="gl1"/>',
    '<Group Self="gr1"/>',
    '<CrossReferenceSource Self="xr1"/>',
  ];

  for (const snippet of newRichTags) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>Ok</Content>${snippet}</CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`;
    const guard = inspectStoryRichObjectGuards(xml);
    assert.equal(guard.safeToCompose, false);
    assert.equal(guard.unsupportedEntries.length, 1);
    assert.throws(
      () => rewriteStoryXml(xml, [{ text: 'Blocked', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' }]),
      /unsupported|ambiguous/i,
    );
  }

  const cleanXml = `<?xml version="1.0" encoding="UTF-8"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Q&amp;A"><CharacterStyleRange><Content>&#x130;stanbul &amp; Ankara</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`;
  const rewritten = rewriteStoryXml(cleanXml, [
    {
      text: 'İstanbul & Ankara',
      paragraphStyleId: 'ParagraphStyle/Q&A',
      characterStyleId: 'CharacterStyle/Vurgu&1',
    },
  ]);
  assert.ok(rewritten.includes('AppliedParagraphStyle="ParagraphStyle/Q&amp;A"'));
  assert.ok(rewritten.includes('AppliedCharacterStyle="CharacterStyle/Vurgu&amp;1"'));
  assert.equal(rewritten.includes('Q&amp;amp;A'), false);
});
