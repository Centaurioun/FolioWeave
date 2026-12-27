import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { STORY_METADATA_LOCAL_TAGS as coreStoryMetadataTags } from '../packages/idml-core/src/index.ts';
import { composeIdmlStories, STORY_METADATA_LOCAL_TAGS as composerStoryMetadataTags } from '../packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';

const expected = ['batch_a', 'batch_b', 'batch_c'].map((storyId, index) => ({
  storyId, paragraphs: [
    { text: `Article ${index + 1} heading`, paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { text: `Article ${index + 1} body.`, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
  ],
}));

async function composedFixture() {
  const source = await buildSyntheticIdmlBuffer('three-active-stories');
  const zip = await JSZip.loadAsync(source);
  for (const item of expected) {
    const name = `Stories/Story_${item.storyId}.xml`;
    zip.file(name, `<?xml version="1.0"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="${item.storyId}" StoryTitle="composed">
      <ParagraphStyleRange AppliedParagraphStyle="${item.paragraphs[0].paragraphStyleId}"><CharacterStyleRange><Content>${item.paragraphs[0].text}</Content><Br/></CharacterStyleRange></ParagraphStyleRange>
      <ParagraphStyleRange AppliedParagraphStyle="${item.paragraphs[1].paragraphStyleId}"><CharacterStyleRange><Content>${item.paragraphs[1].text}</Content></CharacterStyleRange></ParagraphStyleRange>
    </Story></idPkg:Story>`);
  }
  return { source, output: await zip.generateAsync({ type: 'nodebuffer' }) };
}

test('independent QC verifies active story identities, exact paragraph text/styles, and byte-identical other entries', async () => {
  const { source, output } = await composedFixture();
  const qc = await validateIssueCompositionOutput(source, output, expected);
  assert.equal(qc.status, 'passed');
  assert.equal(qc.nativeLayoutVerified, false);
  assert.equal(qc.sourceSha256.length, 64);
  assert.equal(qc.outputSha256.length, 64);
  assert.equal(qc.sourceBytesPreserved, true);
  assert.equal(qc.unchangedEntryCount, 8); // all non-target entries including the orphan story
  assert.deepEqual(qc.verifiedStories, ['batch_a', 'batch_b', 'batch_c']);
});

test('QC rejects wrong text, paragraph boundaries, styles, inactive and duplicate targets', async () => {
  const { source, output } = await composedFixture();
  await assert.rejects(validateIssueCompositionOutput(source, output, [
    { ...expected[0], paragraphs: [{ ...expected[0].paragraphs[0], text: 'altered' }, expected[0].paragraphs[1]] }, expected[1], expected[2],
  ]), /QC_TEXT_MISMATCH/);
  await assert.rejects(validateIssueCompositionOutput(source, output, [
    { ...expected[0], paragraphs: [expected[0].paragraphs[0]] }, expected[1], expected[2],
  ]), /QC_PARAGRAPH_BOUNDARY_MISMATCH/);
  await assert.rejects(validateIssueCompositionOutput(source, output, [
    { ...expected[0], paragraphs: [{ ...expected[0].paragraphs[0], paragraphStyleId: 'wrong' }, expected[0].paragraphs[1]] }, expected[1], expected[2],
  ]), /QC_STYLE_MISMATCH/);
  await assert.rejects(validateIssueCompositionOutput(source, output, [
    ...expected.slice(0, 2), { ...expected[2], storyId: 'uc29' },
  ]), /QC_TARGET_STORY_NOT_ACTIVE/);
  await assert.rejects(validateIssueCompositionOutput(source, output, [expected[0], expected[1], expected[0]]), /QC_TARGET_STORY_IDS_INVALID/);
});

test('QC detects mutations to every non-target package entry', async () => {
  const { source, output } = await composedFixture();
  const zip = await JSZip.loadAsync(output);
  zip.file('Stories/Story_batch_orphan.xml', '<changed/>');
  const mutated = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(validateIssueCompositionOutput(source, mutated, expected), /QC_UNEXPECTED_ENTRY_CHANGE/);
});

test('QC refuses unaccounted target Story markup even when approved paragraphs still match', async () => {
  const { source, output } = await composedFixture();
  for (const [before, after] of [
    ['</Story>', '<Table><Cell><Content>unapproved text</Content></Cell></Table></Story>'],
    ['</CharacterStyleRange>', '<TextVariable>unapproved text</TextVariable></CharacterStyleRange>'],
  ]) {
    const zip = await JSZip.loadAsync(output);
    const name = 'Stories/Story_batch_a.xml';
    const xml = await zip.file(name)!.async('string');
    zip.file(name, xml.replace(before, after));
    await assert.rejects(
      validateIssueCompositionOutput(source, await zip.generateAsync({ type: 'nodebuffer' }), expected),
      /QC_UNSUPPORTED_STORY_STRUCTURE:batch_a/
    );
  }
});

test('QC refuses forbidden declarations in unchanged relationships entries', async () => {
  const { source, output } = await composedFixture();
  const declarations = '<!DOCTYPE Relationships [<!ENTITY unsafe "synthetic">]><Relationships/>';
  const sourceZip = await JSZip.loadAsync(source);
  const outputZip = await JSZip.loadAsync(output);
  sourceZip.file('Resources/links.rels', declarations);
  outputZip.file('Resources/links.rels', declarations);
  await assert.rejects(
    validateIssueCompositionOutput(
      await sourceZip.generateAsync({ type: 'nodebuffer' }),
      await outputZip.generateAsync({ type: 'nodebuffer' }), expected
    ),
    /GUVENLIK_IHLALI_XXE/
  );
});

test('QC rejects an unapproved character style when the approved mapping omits it', async () => {
  const { source, output } = await composedFixture();
  const zip = await JSZip.loadAsync(output);
  const name = 'Stories/Story_batch_a.xml';
  const xml = await zip.file(name)!.async('string');
  zip.file(name, xml.replace('<CharacterStyleRange>', '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Vurgu_Italik">'));
  await assert.rejects(
    validateIssueCompositionOutput(source, await zip.generateAsync({ type: 'nodebuffer' }), expected),
    /QC_CHARACTER_STYLE_MISMATCH:batch_a:0/
  );
});

test('QC rejects output-added attributes on generated paragraph, run and Content elements', async () => {
  const { source, output } = await composedFixture();
  for (const [before, after] of [
    ['<ParagraphStyleRange ', '<ParagraphStyleRange PointSize="99" '],
    ['<CharacterStyleRange>', '<CharacterStyleRange AppliedFont="Unapproved font">'],
    ['<Content>', '<Content xml:space="preserve">'],
  ]) {
    const zip = await JSZip.loadAsync(output);
    const name = 'Stories/Story_batch_a.xml';
    const xml = await zip.file(name)!.async('string');
    zip.file(name, xml.replace(before, after));
    await assert.rejects(
      validateIssueCompositionOutput(source, await zip.generateAsync({ type: 'nodebuffer' }), expected),
      /QC_UNSUPPORTED_STORY_ATTRIBUTE:batch_a/
    );
  }
});

test('QC accepts explicit character mapping and inherited Story metadata from the real writer', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('three-active-stories'));
  const name = 'Stories/Story_batch_a.xml';
  const xml = await zip.file(name)!.async('string');
  zip.file(name, xml.replace('<Story Self=', '<Story xmlns:editorial="urn:synthetic:editorial" TrackChanges="false" editorial:source="synthetic" Self='));
  const source = await zip.generateAsync({ type: 'nodebuffer' });
  const sourceCopy = Buffer.from(source);
  const mapped = expected.map((item) => ({ ...item, paragraphs: item.paragraphs.map((paragraph) => ({
    ...paragraph, characterStyleId: 'CharacterStyle/Vurgu_Italik',
  })) }));
  const output = await composeIdmlStories({ source, replacements: mapped });
  const outputZip = await JSZip.loadAsync(output.buffer);
  assert.match(await outputZip.file(name)!.async('string'), /xmlns:editorial="urn:synthetic:editorial" TrackChanges="false" editorial:source="synthetic"/);
  assert.equal((await validateIssueCompositionOutput(source, output.buffer, mapped)).status, 'passed');
  assert.deepEqual(source, sourceCopy);
});

test('independent QC verifies ordered character runs and paragraph terminators', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const paragraphs = [
    {
      text: 'A bold', paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      characterRuns: [
        { text: 'A ', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
        { text: 'bold', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
      ],
    },
    { text: 'Body', paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
  ];
  const composed = await composeIdmlStories({ source, replacements: [{ storyId: 'u201', paragraphs }] });
  const qc = await validateIssueCompositionOutput(source, composed.buffer, [{ storyId: 'u201', paragraphs }]);
  assert.equal(qc.status, 'passed');
});

async function buildMetadataStoryFixture() {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(base);
  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201" StoryTitle="Metadata Fixture">
    <Properties>
      <Label>
        <KeyValuePair Key="author" Value="Editorial"/>
      </Label>
    </Properties>
    <StoryPreference OpticalMarginAlignment="false" OpticalMarginSize="12" FrameType="TextFrameType"/>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Original Heading</Content>
        <Br/>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Original Body</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <InCopyExportOption IncludeGraphicProxies="true" IncludeAllResources="false"/>
  </Story>
</idPkg:Story>`
  );
  const source = await zip.generateAsync({ type: 'nodebuffer' });
  const replacements = [
    {
      storyId: 'u201',
      paragraphs: [
        { text: 'Composed Heading', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
        { text: 'Composed Body', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      ],
    },
  ];
  const composed = await composeIdmlStories({ source, replacements });
  return { source, composed: composed.buffer, replacements };
}

test('QC shares canonical STORY_METADATA_LOCAL_TAGS and accepts composed standard InDesign Story metadata', async () => {
  assert.equal(coreStoryMetadataTags, composerStoryMetadataTags);
  assert.deepEqual([...coreStoryMetadataTags].sort(), ['InCopyExportOption', 'Properties', 'StoryPreference']);

  const { source, composed, replacements } = await buildMetadataStoryFixture();
  const qc = await validateIssueCompositionOutput(source, composed, replacements);
  assert.equal(qc.status, 'passed');
  assert.equal(qc.nativeLayoutVerified, false);
  assert.deepEqual(qc.verifiedStories, ['u201']);
});

test('QC rejects tampered, deleted, injected, or reordered Story metadata siblings', async () => {
  const { source, composed, replacements } = await buildMetadataStoryFixture();
  const mutateStory = async (transform: (xml: string) => string): Promise<Buffer> => {
    const zip = await JSZip.loadAsync(composed);
    const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
    const nextXml = transform(xml);
    assert.notEqual(nextXml, xml, 'test mutation must modify Story XML');
    zip.file('Stories/Story_u201.xml', nextXml);
    return zip.generateAsync({ type: 'nodebuffer' });
  };

  // Mutated attribute inside StoryPreference
  const mutatedAttr = await mutateStory((xml) =>
    xml.replace('OpticalMarginSize="12"', 'OpticalMarginSize="14"')
  );
  await assert.rejects(
    validateIssueCompositionOutput(source, mutatedAttr, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Mutated nested metadata inside Properties
  const mutatedNested = await mutateStory((xml) =>
    xml.replace('Value="Editorial"', 'Value="Tampered"')
  );
  await assert.rejects(
    validateIssueCompositionOutput(source, mutatedNested, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Deleted InCopyExportOption
  const deletedMeta = await mutateStory((xml) =>
    xml.replace(/<InCopyExportOption[^>]*\/>/, '')
  );
  await assert.rejects(
    validateIssueCompositionOutput(source, deletedMeta, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Injected extra Properties element
  const injectedMeta = await mutateStory((xml) =>
    xml.replace('</Story>', '<Properties><Label><KeyValuePair Key="injected" Value="1"/></Label></Properties></Story>')
  );
  await assert.rejects(
    validateIssueCompositionOutput(source, injectedMeta, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Reordered leading metadata siblings (StoryPreference moved before Properties)
  const swappedLeading = await mutateStory((xml) => {
    const prefMatch = xml.match(/<StoryPreference[^>]*\/>/);
    assert.ok(prefMatch);
    return xml.replace(prefMatch[0], '').replace('<Properties>', `${prefMatch[0]}<Properties>`);
  });
  await assert.rejects(
    validateIssueCompositionOutput(source, swappedLeading, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Reordered trailing metadata moved before ParagraphStyleRange block
  const movedTrailingBeforeParagraphs = await mutateStory((xml) => {
    const inCopyMatch = xml.match(/<InCopyExportOption[^>]*\/>/);
    assert.ok(inCopyMatch);
    return xml.replace(inCopyMatch[0], '').replace('<ParagraphStyleRange ', `${inCopyMatch[0]}<ParagraphStyleRange `);
  });
  await assert.rejects(
    validateIssueCompositionOutput(source, movedTrailingBeforeParagraphs, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );

  // Interleaved metadata sibling placed between ParagraphStyleRange nodes
  const interleavedMeta = await mutateStory((xml) => {
    const prefMatch = xml.match(/<StoryPreference[^>]*\/>/);
    assert.ok(prefMatch);
    return xml.replace(prefMatch[0], '').replace('</ParagraphStyleRange>', `</ParagraphStyleRange>${prefMatch[0]}`);
  });
  await assert.rejects(
    validateIssueCompositionOutput(source, interleavedMeta, replacements),
    /QC_STORY_METADATA_CHANGED:u201/
  );
});

test('QC continues rejecting unsupported rich-object children on metadata-bearing Stories', async () => {
  const { source, composed, replacements } = await buildMetadataStoryFixture();
  for (const [tag, snippet] of [
    ['Table', '<Table><Cell><Content>unapproved</Content></Cell></Table>'],
    ['Footnote', '<Footnote><ParagraphStyleRange><CharacterStyleRange><Content>fn</Content></CharacterStyleRange></ParagraphStyleRange></Footnote>'],
    ['HyperlinkTextSource', '<HyperlinkTextSource Self="hl1"/>'],
  ] as const) {
    const zip = await JSZip.loadAsync(composed);
    const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
    zip.file('Stories/Story_u201.xml', xml.replace('</Story>', `${snippet}</Story>`));
    await assert.rejects(
      validateIssueCompositionOutput(source, await zip.generateAsync({ type: 'nodebuffer' }), replacements),
      new RegExp(`QC_UNSUPPORTED_STORY_STRUCTURE:u201:${tag}`)
    );
  }
});

test('QC passes for both raw XML-encoded and decoded style IDs containing &, <, >, ", and \'', async () => {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(base);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  const encodedParaHeading = 'ParagraphStyle/Kültür &amp; Sanat';
  const decodedParaHeading = 'ParagraphStyle/Kültür & Sanat';
  const encodedParaBody = 'ParagraphStyle/Q&amp;A &lt;Body&gt; &quot;Tr&quot; &apos;1&apos;';
  const decodedParaBody = 'ParagraphStyle/Q&A <Body> "Tr" \'1\'';
  const encodedCharEmphasis = 'CharacterStyle/Note &amp; Ref &lt;i&gt; &quot;Q&quot; &apos;x&apos;';
  const decodedCharEmphasis = 'CharacterStyle/Note & Ref <i> "Q" \'x\'';

  zip.file(
    'Resources/Styles.xml',
    stylesXml
      .replace(
        '</RootParagraphStyleGroup>',
        `  <ParagraphStyle Self="${encodedParaHeading}" Name="Kültür &amp; Sanat" PointSize="16"/>\n` +
        `  <ParagraphStyle Self="${encodedParaBody}" Name="Q&amp;A &lt;Body&gt; &quot;Tr&quot; &apos;1&apos;" PointSize="10"/>\n  </RootParagraphStyleGroup>`,
      )
      .replace(
        '</RootCharacterStyleGroup>',
        `  <CharacterStyle Self="${encodedCharEmphasis}" Name="Note &amp; Ref &lt;i&gt; &quot;Q&quot; &apos;x&apos;"/>\n  </RootCharacterStyleGroup>`,
      ),
  );
  const source = await zip.generateAsync({ type: 'nodebuffer' });

  for (const variant of [
    {
      label: 'raw-xml-encoded',
      headingStyle: encodedParaHeading,
      bodyStyle: encodedParaBody,
      charStyle: encodedCharEmphasis,
    },
    {
      label: 'decoded',
      headingStyle: decodedParaHeading,
      bodyStyle: decodedParaBody,
      charStyle: decodedCharEmphasis,
    },
  ]) {
    const paragraphs = [
      {
        text: 'Kültür & Sanat Dosyası',
        paragraphStyleId: variant.headingStyle,
        characterStyleId: variant.charStyle,
      },
      {
        text: 'Düz metin ve vurgulu ifade.',
        paragraphStyleId: variant.bodyStyle,
        characterRuns: [
          { text: 'Düz metin ve ' },
          { text: 'vurgulu ifade.', characterStyleId: variant.charStyle },
        ],
      },
    ];
    const composed = await composeIdmlStories({
      source,
      replacements: [{ storyId: 'u201', paragraphs }],
    });
    const qc = await validateIssueCompositionOutput(source, composed.buffer, [
      { storyId: 'u201', paragraphs },
    ]);
    assert.equal(qc.status, 'passed', `expected QC to pass for ${variant.label} entity style IDs`);
    assert.deepEqual(qc.verifiedStories, ['u201']);

    // Negative check: mismatched entity-bearing style ID must still fail QC
    await assert.rejects(
      validateIssueCompositionOutput(source, composed.buffer, [
        {
          storyId: 'u201',
          paragraphs: [
            { ...paragraphs[0]!, paragraphStyleId: 'ParagraphStyle/Kültür &amp; Bilim' },
            paragraphs[1]!,
          ],
        },
      ]),
      /QC_STYLE_MISMATCH:u201:0/,
    );
  }
});
