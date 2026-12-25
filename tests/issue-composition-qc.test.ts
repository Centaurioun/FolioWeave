import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { composeIdmlStories } from '../packages/idml-core/src/composer/index.ts';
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

test('QC accepts preserved Properties, StoryPreference, and InCopyExportOption Story metadata children end-to-end', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('three-active-stories'));
  const name = 'Stories/Story_batch_a.xml';
  const xml = await zip.file(name)!.async('string');
  const leadingMeta = [
    '<Properties><Label><KeyValuePair Key="editorial-slot" Value="cover-lead"/></Label></Properties>',
    '<StoryPreference OpticalMarginAlignment="false" OpticalMarginSize="12" FrameType="TextFrameType"/>',
  ].join('');
  const trailingMeta = '<InCopyExportOption IncludeGraphicProxies="true" IncludeAllResources="false"/>';
  const withMetadata = xml
    .replace('<ParagraphStyleRange ', `${leadingMeta}<ParagraphStyleRange `)
    .replace('</Story>', `${trailingMeta}</Story>`);
  zip.file(name, withMetadata);
  const source = await zip.generateAsync({ type: 'nodebuffer' });

  const composed = await composeIdmlStories({ source, replacements: expected });
  const qc = await validateIssueCompositionOutput(source, composed.buffer, expected);
  assert.equal(qc.status, 'passed');

  const outZip = await JSZip.loadAsync(composed.buffer);
  const outXml = await outZip.file(name)!.async('string');
  assert.match(outXml, /<Properties><Label><KeyValuePair Key="editorial-slot" Value="cover-lead"\/><\/Label><\/Properties>/);
  assert.match(outXml, /<StoryPreference OpticalMarginAlignment="false" OpticalMarginSize="12" FrameType="TextFrameType"\/>/);
  assert.match(outXml, /<InCopyExportOption IncludeGraphicProxies="true" IncludeAllResources="false"\/>/);
});

test('QC rejects injected, removed, mutated, or reordered Story metadata children', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('three-active-stories'));
  const name = 'Stories/Story_batch_a.xml';
  const xml = await zip.file(name)!.async('string');
  const leadingMeta = [
    '<Properties><Label><KeyValuePair Key="editorial-slot" Value="cover-lead"/></Label></Properties>',
    '<StoryPreference OpticalMarginAlignment="false" OpticalMarginSize="12"/>',
  ].join('');
  const trailingMeta = '<InCopyExportOption IncludeGraphicProxies="true" IncludeAllResources="false"/>';
  zip.file(
    name,
    xml
      .replace('<ParagraphStyleRange ', `${leadingMeta}<ParagraphStyleRange `)
      .replace('</Story>', `${trailingMeta}</Story>`)
  );
  const source = await zip.generateAsync({ type: 'nodebuffer' });
  const composed = await composeIdmlStories({ source, replacements: expected });

  const mutations: Array<{ label: string; transform: (storyXml: string) => string }> = [
    {
      label: 'mutate nested Properties value',
      transform: (s) => s.replace('Value="cover-lead"', 'Value="tampered"'),
    },
    {
      label: 'mutate StoryPreference attribute',
      transform: (s) => s.replace('OpticalMarginSize="12"', 'OpticalMarginSize="24"'),
    },
    {
      label: 'inject extra metadata child',
      transform: (s) => s.replace('</Story>', '<Properties><Label><KeyValuePair Key="injected" Value="1"/></Label></Properties></Story>'),
    },
    {
      label: 'remove trailing InCopyExportOption',
      transform: (s) => s.replace(/<InCopyExportOption[^>]*\/>/, ''),
    },
    {
      label: 'move leading StoryPreference after paragraphs',
      transform: (s) => {
        const match = s.match(/<StoryPreference[^>]*\/>/)![0];
        return s.replace(match, '').replace('</Story>', `${match}</Story>`);
      },
    },
    {
      label: 'inject unsupported Table child alongside valid metadata',
      transform: (s) => s.replace('</Story>', '<Table><Cell><Content>unapproved</Content></Cell></Table></Story>'),
    },
    {
      label: 'interleave StoryPreference between ParagraphStyleRange nodes',
      transform: (s) => {
        const match = s.match(/<StoryPreference[^>]*\/>/)![0];
        return s.replace(match, '').replace('</ParagraphStyleRange><ParagraphStyleRange ', `</ParagraphStyleRange>${match}<ParagraphStyleRange `);
      },
    },
  ];

  for (const { label, transform } of mutations) {
    const outZip = await JSZip.loadAsync(composed.buffer);
    const outXml = await outZip.file(name)!.async('string');
    const mutatedXml = transform(outXml);
    assert.notEqual(mutatedXml, outXml, `mutation "${label}" should alter XML`);
    outZip.file(name, mutatedXml);
    await assert.rejects(
      validateIssueCompositionOutput(source, await outZip.generateAsync({ type: 'nodebuffer' }), expected),
      /QC_UNSUPPORTED_STORY_STRUCTURE:batch_a/,
      `expected QC to reject: ${label}`
    );
  }
});

test('QC rejects output that injects Story metadata elements absent from source', async () => {
  const { source, output } = await composedFixture();
  for (const injected of [
    '<Properties><Label><KeyValuePair Key="smuggled" Value="yes"/></Label></Properties>',
    '<StoryPreference OpticalMarginAlignment="true"/>',
    '<InCopyExportOption IncludeGraphicProxies="false"/>',
  ]) {
    const outZip = await JSZip.loadAsync(output);
    const name = 'Stories/Story_batch_a.xml';
    const xml = await outZip.file(name)!.async('string');
    outZip.file(name, xml.replace('<ParagraphStyleRange ', `${injected}<ParagraphStyleRange `));
    await assert.rejects(
      validateIssueCompositionOutput(source, await outZip.generateAsync({ type: 'nodebuffer' }), expected),
      /QC_UNSUPPORTED_STORY_STRUCTURE:batch_a/
    );
  }
});
