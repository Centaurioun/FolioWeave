import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  composeIdmlStories,
  composeIdmlStoriesWithSessions,
  composeIdmlStory,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
} from '../packages/idml-core/src/composer/index.ts';
import {
  canonicalizeIdmlStyleId,
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
} from '../packages/idml-core/src/index.ts';

test('composes a single active simple Story and labels structural-only proof', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const result = await composeIdmlStory({
    source, storyId: 'u201', text: 'Yeni & güvenli <metin>',
    paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
  });
  assert.notEqual(result.sourceSha256, result.outputSha256);
  assert.equal(result.changedStoryId, 'u201');
  assert.equal(result.nativeLayoutVerified, false);
  assert.equal(result.overset, 'not-measured');
  assert.equal(result.proofLabel, 'approximate-structural-idml');
  const zip = await JSZip.loadAsync(result.buffer);
  assert.equal(await zip.file('Stories/Story_u201.xml')!.async('string').then((s) => s.includes('Yeni &amp; güvenli &lt;metin&gt;')), true);
  const localNameLength = result.buffer.readUInt16LE(26);
  assert.equal(result.buffer.toString('utf8', 30, 30 + localNameLength), 'mimetype');
  assert.equal(result.buffer.readUInt16LE(8), 0); // local header compression method: STORE
});

test('refuses orphan Stories and safely replaces supported multi-range Stories', async () => {
  const orphan = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  await assert.rejects(() => composeIdmlStory({
    source: orphan, storyId: 'uc29', text: 'must refuse', paragraphStyleId: 'ParagraphStyle/Govde_Metin',
  }), /not an active editable document Story/);
  const multi = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const composed = await composeIdmlStory({
    source: multi, storyId: 'u320', paragraphs: ['Body paragraph one', 'Body paragraph two'], paragraphStyleId: 'ParagraphStyle/Govde_Metin',
  });
  const zip = await JSZip.loadAsync(composed.buffer);
  const xml = await zip.file('Stories/Story_u320.xml')!.async('string');
  assert.match(xml, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/Govde_Metin"><CharacterStyleRange><Content>Body paragraph one<\/Content><Br\/><\/CharacterStyleRange><\/ParagraphStyleRange><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/Govde_Metin"><CharacterStyleRange><Content>Body paragraph two<\/Content>/);
  assert.equal((xml.match(/<Br\/>/g) ?? []).length, 1);
  const report = await inspectIdmlBuffer(composed.buffer, { fileId: 'reviewed-output', fileName: 'reviewed.idml' });
  const story = report.stories.find((item) => item.storyId === 'u320')!;
  assert.equal(story.paragraphCount, 2);
  assert.equal(story.characterCount, 'Body paragraph one\nBody paragraph two'.length);
});

test('refuses unknown style identifiers', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  await assert.rejects(() => composeIdmlStory({
    source, storyId: 'u201', text: 'x', paragraphStyleId: 'missing',
  }), /does not resolve/);
});

test('retains explicit paragraph boundaries as separate IDML paragraph ranges', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const result = await composeIdmlStory({
    source, storyId: 'u201', paragraphs: ['First paragraph', 'Second paragraph'],
    paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
  });
  const zip = await JSZip.loadAsync(result.buffer);
  const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
  assert.match(xml, /<ParagraphStyleRange[^>]*><CharacterStyleRange[^>]*><Content>First paragraph<\/Content><Br\/><\/CharacterStyleRange><\/ParagraphStyleRange><ParagraphStyleRange[^>]*><CharacterStyleRange[^>]*><Content>Second paragraph<\/Content>/);
  assert.equal((xml.match(/<Br\/>/g) ?? []).length, 1);
  assert.equal((xml.match(/<Content>/g) ?? []).length, 2);
  const report = await inspectIdmlBuffer(result.buffer, { fileId: 'paragraph-output', fileName: 'paragraphs.idml' });
  const story = report.stories.find((item) => item.storyId === 'u201')!;
  assert.equal(story.paragraphCount, 2);
  assert.equal(story.characterCount, 'First paragraph\nSecond paragraph'.length);
});

test('applies role-specific paragraph and character styles for mapped paragraphs', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const result = await composeIdmlStory({
    source, storyId: 'u201', paragraphs: [
      { text: 'Headline', paragraphStyleId: 'ParagraphStyle/Baslik_Ana', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
      { text: 'Body', paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterStyleId: 'CharacterStyle/Vurgu_Italik' },
    ],
  });
  const zip = await JSZip.loadAsync(result.buffer);
  const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
  assert.match(xml, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/Baslik_Ana"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle\/Konusmaci_Kalin"><Content>Headline<\/Content><Br\/><\/CharacterStyleRange><\/ParagraphStyleRange><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/Govde_Metin"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle\/Vurgu_Italik"><Content>Body<\/Content><\/CharacterStyleRange><\/ParagraphStyleRange>/);
  assert.equal((xml.match(/<Br\/>/g) ?? []).length, 1);
});

test('preserves ordered character-style runs while writing a single real paragraph terminator', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeIdmlStory({
    source,
    storyId: 'u201',
    paragraphs: [
      {
        text: 'A bold',
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        characterRuns: [
          { text: 'A ' },
          { text: 'bold', characterStyleId: 'CharacterStyle/Konusmaci_Kalin' },
        ],
      },
      { text: 'Next', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
  });
  const zip = await JSZip.loadAsync(composed.buffer);
  const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
  assert.match(xml, /<Content>A <\/Content><\/CharacterStyleRange><CharacterStyleRange AppliedCharacterStyle="CharacterStyle\/Konusmaci_Kalin"><Content>bold<\/Content><Br\/><\/CharacterStyleRange>/);
  assert.equal((xml.match(/<Br\/>/g) ?? []).length, 1);
  const report = await inspectIdmlBuffer(composed.buffer, { fileId: 'run-output', fileName: 'runs.idml' });
  assert.equal(report.stories.find((item) => item.storyId === 'u201')?.paragraphCount, 2);
});

test('rejects empty character style IDs in ordered runs', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  await assert.rejects(() => composeIdmlStory({
    source,
    storyId: 'u201',
    paragraphs: [{
      text: 'x',
      paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      characterRuns: [{ text: 'x', characterStyleId: '' }],
    }],
  }), /Character-style runs must be a non-empty ordered partition/);
});

test('reads paragraph marks and forced line breaks inside one paragraph style range', async () => {
  const storyXml = `<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="u201"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin"><CharacterStyleRange><Content>First paragraph</Content><Br/></CharacterStyleRange><CharacterStyleRange><Content>Second\u2028forced line</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`;
  const extracted = extractStoryParagraphsFromXml(storyXml);
  assert.deepEqual(extracted.map((paragraph) => paragraph.text), ['First paragraph', 'Second\u2028forced line']);

  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(source);
  zip.file('Stories/Story_u201.xml', storyXml);
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'paragraph-mark-source', fileName: 'paragraph-mark-source.idml',
  });
  assert.equal(report.stories.find((story) => story.storyId === 'u201')?.paragraphCount, 2);
});

test('preserves tabs and maps forced line breaks to IDML U+2028', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const result = await composeIdmlStory({
    source, storyId: 'u201', paragraphs: ['bir\tiki\nüç'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
  });
  const zip = await JSZip.loadAsync(result.buffer);
  const xml = await zip.file('Stories/Story_u201.xml')!.async('string');
  assert.ok(xml.includes('bir\tiki\u2028üç'));
});

test('composes three active Stories atomically and preserves unselected package bytes', async () => {
  const base = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const sourceZip = await JSZip.loadAsync(base);
  const templateStory = await sourceZip.file('Stories/Story_u320.xml')!.async('string');
  sourceZip.file('Stories/Story_u330.xml', templateStory.replaceAll('u320', 'u330'));
  const map = await sourceZip.file('designmap.xml')!.async('string');
  sourceZip.file('designmap.xml', map.replace('</Document>', '  <idPkg:Story src="Stories/Story_u330.xml"/>\n</Document>'));
  const spread = await sourceZip.file('Spreads/Spread_u300.xml')!.async('string');
  const frame = spread.match(/<TextFrame Self="tf_body_25"[^>]*>[\s\S]*?<\/TextFrame>/)![0]
    .replace('tf_body_25', 'tf_body_330').replace('ParentStory="u320"', 'ParentStory="u330"');
  sourceZip.file('Spreads/Spread_u300.xml', spread.replace('</Spread>', `    ${frame}\n  </Spread>`));
  const source = await sourceZip.generateAsync({ type: 'nodebuffer' });
  const before = await JSZip.loadAsync(source);
  const untouched = await before.file('Stories/Story_uc29.xml')!.async('nodebuffer');
  const unrelated = await before.file('Resources/Fonts.xml')!.async('nodebuffer');
  const result = await composeIdmlStories({ source, replacements: [
    { storyId: 'u310', paragraphs: ['Headline'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { storyId: 'u320', paragraphs: ['Body', 'Second body'], paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    { storyId: 'u330', paragraphs: [{ text: 'Styled', paragraphStyleId: 'ParagraphStyle/Govde_Metin', characterStyleId: 'CharacterStyle/Vurgu_Italik' }] },
  ] });
  assert.deepEqual(result.changedStoryIds, ['u310', 'u320', 'u330']);
  const out = await JSZip.loadAsync(result.buffer);
  for (const [id, expected] of [['u310', 'Headline'], ['u320', 'Body'], ['u330', 'Styled']]) {
    const xml = await out.file(`Stories/Story_${id}.xml`)!.async('string');
    assert.ok(xml.includes(expected));
  }
  const body = await out.file('Stories/Story_u320.xml')!.async('string');
  assert.equal((body.match(/<ParagraphStyleRange/g) ?? []).length, 2);
  assert.equal((await out.file('Stories/Story_u330.xml')!.async('string')).includes('AppliedCharacterStyle="CharacterStyle/Vurgu_Italik"'), true);
  assert.deepEqual(await out.file('Stories/Story_uc29.xml')!.async('nodebuffer'), untouched);
  assert.deepEqual(await out.file('Resources/Fonts.xml')!.async('nodebuffer'), unrelated);
});

test('identical batch inputs produce identical ZIP hashes across timestamp boundaries', async () => {
  const source = await buildSyntheticIdmlBuffer('three-active-stories');
  const replacements = [
    { storyId: 'batch_a', paragraphs: ['Başlık'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { storyId: 'batch_b', paragraphs: ['Gövde'], paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    { storyId: 'batch_c', paragraphs: ['Alıntı'], paragraphStyleId: 'ParagraphStyle/Soru_Etiketi' },
  ];
  const first = await composeIdmlStories({ source, replacements });
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const second = await composeIdmlStories({ source, replacements });
  const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(first.buffer), digest(second.buffer));
  assert.equal(first.outputSha256, second.outputSha256);

  const zip = await JSZip.loadAsync(first.buffer);
  assert.equal(Object.values(zip.files).filter((entry) => entry.dir).length, 0, 'implicit directory entries are not emitted');
  assert.ok(Object.values(zip.files).every((entry) => entry.date.getTime() === new Date('2000-01-01T00:00:00.000Z').getTime()));
  const localNameLength = first.buffer.readUInt16LE(26);
  assert.equal(first.buffer.toString('utf8', 30, 30 + localNameLength), 'mimetype');
  assert.equal(first.buffer.readUInt16LE(8), 0, 'IDML mimetype remains stored without compression');
  await inspectIdmlBuffer(first.buffer, { fileId: 'deterministic-output', fileName: 'deterministic.idml' });
});

test('prevalidates duplicate and unsafe batch targets', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  await assert.rejects(() => composeIdmlStories({ source, replacements: [
    { storyId: 'u310', paragraphs: ['a'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
    { storyId: 'u310', paragraphs: ['b'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
  ] }), /Duplicate or unsafe/);
  await assert.rejects(() => composeIdmlStories({ source, replacements: [
    { storyId: '../u310', paragraphs: ['a'], paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
  ] }), /Duplicate or unsafe/);
});

test('inspectIdmlBuffer preserves interleaved Content/Br order, direct ParagraphStyleRange Br, and decodes Turkish XML entities', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(source);
  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>&#x130;stanbul &amp; &#x131;zmir</Content>
        <Br/>
        <Content>D&#xFC;nya &lt;2026&gt;</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <Br/>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Son &quot;paragraf&quot; &apos;ok&apos;</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`,
  );

  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'ordered-entities',
    fileName: 'ordered-entities.idml',
  });
  const story = report.stories.find((item) => item.storyId === 'u201')!;
  const expectedText = 'İstanbul & ızmir\nDünya <2026>\nSon "paragraf" \'ok\'';
  assert.equal(story.editSafety, 'safe-editable');
  assert.deepEqual(story.unsupportedConstructs, []);
  assert.equal(story.sampleExcerpt, expectedText);
  assert.equal(story.characterCount, expectedText.length);
  assert.equal(story.wordCount, 8);
  assert.equal(story.paragraphCount, 3);
});

test('composeIdmlStory decodes style IDs on ingest and accepts both canonical and legacy pre-escaped IDs without double-escaping', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(source);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  zip.file(
    'Resources/Styles.xml',
    stylesXml.replace(
      '</RootParagraphStyleGroup>',
      '    <ParagraphStyle Self="ParagraphStyle/Q&amp;A" Name="Q&amp;A" PointSize="11"><Properties><BasedOn type="string">ParagraphStyle/Kültür &amp; Sanat</BasedOn></Properties></ParagraphStyle>\n    <ParagraphStyle Self="ParagraphStyle/Kültür &amp; Sanat" Name="Kültür &amp; Sanat" PointSize="11"/>\n  </RootParagraphStyleGroup>',
    ).replace(
      '</RootCharacterStyleGroup>',
      '    <CharacterStyle Self="CharacterStyle/R&amp;D" Name="R&amp;D"/>\n  </RootCharacterStyleGroup>',
    ),
  );
  const modifiedSource = await zip.generateAsync({ type: 'nodebuffer' });

  const session = await inspectIdmlArchiveSession(modifiedSource, {
    fileId: 'qa-style-source',
    fileName: 'qa-style-source.idml',
  });
  const qaStyle = session.report.styles.find((s) => s.styleId === 'ParagraphStyle/Q&A');
  const rdStyle = session.report.styles.find((s) => s.styleId === 'CharacterStyle/R&D');
  assert.ok(qaStyle, 'Resources/Styles.xml decodes @_Self to canonical ParagraphStyle/Q&A');
  assert.equal(qaStyle.name, 'Q&A');
  assert.equal(qaStyle.basedOn, 'ParagraphStyle/Kültür & Sanat');
  assert.ok(rdStyle, 'Resources/Styles.xml decodes @_Self to canonical CharacterStyle/R&D');
  assert.equal(rdStyle.name, 'R&D');
  assert.equal(session.paragraphStyleIds.has('ParagraphStyle/Q&A'), true);
  assert.equal(session.paragraphStyleIds.has('ParagraphStyle/Q&amp;A'), false);
  assert.equal(session.characterStyleIds.has('CharacterStyle/R&D'), true);

  for (const [paragraphStyleId, characterStyleId] of [
    [qaStyle.styleId, rdStyle.styleId],
    ['ParagraphStyle/Q&amp;A', 'CharacterStyle/R&amp;D'],
  ] as const) {
    const composed = await composeIdmlStory({
      source: modifiedSource,
      storyId: 'u201',
      paragraphs: [
        {
          text: 'Soru & Cevap',
          paragraphStyleId,
          characterStyleId,
        },
      ],
    });

    const outZip = await JSZip.loadAsync(composed.buffer);
    const storyXml = await outZip.file('Stories/Story_u201.xml')!.async('string');
    assert.ok(storyXml.includes('AppliedParagraphStyle="ParagraphStyle/Q&amp;A"'));
    assert.ok(storyXml.includes('AppliedCharacterStyle="CharacterStyle/R&amp;D"'));
    assert.equal(storyXml.includes('&amp;amp;'), false);
  }
});

test('canonicalizeIdmlStyleId, inspection, default composition, and multi-frame composition handle &, <, >, ", \', Turkish UTF-8, and literal entity-like style names', async () => {
  assert.equal(canonicalizeIdmlStyleId('ParagraphStyle/Kültür &amp; Sanat'), 'ParagraphStyle/Kültür & Sanat');
  assert.equal(canonicalizeIdmlStyleId('ParagraphStyle/A &lt; B &gt; &quot;C&quot; &apos;D&apos;'), 'ParagraphStyle/A < B > "C" \'D\'');
  assert.equal(canonicalizeIdmlStyleId('ParagraphStyle/&#x130;stanbul &#38; &#x131;zmir'), 'ParagraphStyle/İstanbul & ızmir');
  assert.equal(canonicalizeIdmlStyleId('ParagraphStyle/A & B &lt; C'), 'ParagraphStyle/A & B &lt; C');

  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(source);
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  zip.file(
    'Resources/Styles.xml',
    stylesXml
      .replace(
        '</RootParagraphStyleGroup>',
        [
          '    <ParagraphStyle Self="ParagraphStyle/Kültür &amp; Sanat" Name="Kültür &amp; Sanat" PointSize="11"/>',
          '    <ParagraphStyle Self="ParagraphStyle/All &amp; &lt; &gt; &quot; &apos;" Name="All &amp; &lt; &gt; &quot; &apos;" PointSize="11"/>',
          '    <ParagraphStyle Self="ParagraphStyle/Literal &amp;amp; Name" Name="Literal &amp;amp; Name" PointSize="11"/>',
          '  </RootParagraphStyleGroup>',
        ].join('\n'),
      )
      .replace(
        '</RootCharacterStyleGroup>',
        [
          '    <CharacterStyle Self="CharacterStyle/Note &amp; Ref" Name="Note &amp; Ref"/>',
          '    <CharacterStyle Self="CharacterStyle/Tag &lt;&quot;&apos;&gt; &amp; Co" Name="Tag &lt;&quot;&apos;&gt; &amp; Co"/>',
          '  </RootCharacterStyleGroup>',
        ].join('\n'),
      ),
  );
  const entitySource = await zip.generateAsync({ type: 'nodebuffer' });

  const session = await inspectIdmlArchiveSession(entitySource, {
    fileId: 'entity-styles-source',
    fileName: 'entity-styles-source.idml',
  });
  const pTur = 'ParagraphStyle/Kültür & Sanat';
  const pAll = 'ParagraphStyle/All & < > " \'';
  const pLit = 'ParagraphStyle/Literal &amp; Name';
  const cNote = 'CharacterStyle/Note & Ref';
  const cAll = 'CharacterStyle/Tag <"\'> & Co';

  assert.equal(session.paragraphStyleIds.has(pTur), true);
  assert.equal(session.paragraphStyleIds.has(pAll), true);
  assert.equal(session.paragraphStyleIds.has(pLit), true);
  assert.equal(session.characterStyleIds.has(cNote), true);
  assert.equal(session.characterStyleIds.has(cAll), true);

  const composed = await composeIdmlStoriesWithSessions({
    source: entitySource,
    sourceSession: session,
    replacements: [
      {
        storyId: 'u201',
        paragraphs: [
          {
            text: 'Kültür & Sanat',
            paragraphStyleId: pTur,
            characterRuns: [
              { text: 'Kültür ', characterStyleId: cNote },
              { text: '& Sanat', characterStyleId: cAll },
            ],
          },
          { text: 'Entity chars', paragraphStyleId: pAll, characterStyleId: cAll },
          { text: 'Literal entity name', paragraphStyleId: pLit },
        ],
      },
    ],
  });

  const outStoryXml = composed.outputSession.entries.get('Stories/Story_u201.xml')!.buffer.toString('utf8');
  assert.ok(outStoryXml.includes('AppliedParagraphStyle="ParagraphStyle/Kültür &amp; Sanat"'));
  assert.ok(outStoryXml.includes('AppliedParagraphStyle="ParagraphStyle/All &amp; &lt; &gt; &quot; &apos;"'));
  assert.ok(outStoryXml.includes('AppliedParagraphStyle="ParagraphStyle/Literal &amp;amp; Name"'));
  assert.ok(outStoryXml.includes('AppliedCharacterStyle="CharacterStyle/Note &amp; Ref"'));
  assert.ok(outStoryXml.includes('AppliedCharacterStyle="CharacterStyle/Tag &lt;&quot;&apos;&gt; &amp; Co"'));

  const reinspectedStory = composed.outputSession.storiesById.get('u201')![0]!;
  assert.ok(reinspectedStory.appliedParagraphStyles.includes(pTur));
  assert.ok(reinspectedStory.appliedParagraphStyles.includes(pAll));
  assert.ok(reinspectedStory.appliedParagraphStyles.includes(pLit));
  assert.ok(reinspectedStory.appliedCharacterStyles.includes(cNote));
  assert.ok(reinspectedStory.appliedCharacterStyles.includes(cAll));

  // Multi-frame composition accepts both canonical decoded and legacy XML-encoded style IDs
  const multiFrame = await composeMultiFrameIdmlPackage({
    source: entitySource,
    storyId: 'u201',
    paragraphs: [
      {
        text: 'Multi-frame canonical',
        paragraphStyleId: pAll,
        characterStyleId: cAll,
      },
      {
        text: 'Multi-frame legacy',
        paragraphStyleId: 'ParagraphStyle/Kültür &amp; Sanat',
        characterStyleId: 'CharacterStyle/Note &amp; Ref',
      },
    ],
    frames: [{ frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' }],
  });
  assert.equal(multiFrame.extractedParagraphs[0]?.paragraphStyleId, pAll);
  assert.equal(multiFrame.extractedParagraphs[0]?.characterStyleId, cAll);
  assert.equal(multiFrame.extractedParagraphs[1]?.paragraphStyleId, pTur);
  assert.equal(multiFrame.extractedParagraphs[1]?.characterStyleId, cNote);
});

test('DOCX entities round-trip through composeIdmlStories without &amp;amp; double-escaping', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'article-docx-roundtrip-entities',
    sourceFileId: 'docx-roundtrip-entities',
    fileName: 'complex.docx',
  });
  const tableSegment = article.segments.find((segment) => segment.role === 'table');
  assert.ok(tableSegment, 'expected table segment from complex-article DOCX fixture');

  const lines = tableSegment.text.split('\n').flatMap((row) => row.split(' | ')).filter((cell) => cell.includes('&'));
  assert.deepEqual(lines, ['Linotype & Tipo', 'InDesign & Ofset']);

  const idmlSource = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeIdmlStories({
    source: idmlSource,
    replacements: [
      {
        storyId: 'u201',
        paragraphs: lines,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      },
    ],
  });

  const outZip = await JSZip.loadAsync(composed.buffer);
  const storyXml = await outZip.file('Stories/Story_u201.xml')!.async('string');
  assert.ok(storyXml.includes('<Content>Linotype &amp; Tipo</Content>'), 'expected single-escaped Linotype &amp; Tipo');
  assert.ok(storyXml.includes('<Content>InDesign &amp; Ofset</Content>'), 'expected single-escaped InDesign &amp; Ofset');
  assert.ok(!storyXml.includes('&amp;amp;'), 'IDML output must not contain double-escaped &amp;amp;');
});

test('round-trips DOCX XML entities through parseDocxBuffer and composeIdmlStories without double-escaping', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'article-roundtrip',
    sourceFileId: 'docx-roundtrip',
    fileName: 'complex.docx',
  });
  const tableSegment = article.segments.find((segment) => segment.role === 'table')!;
  const tableRows = tableSegment.text.split('\n');
  const linotypeCell = tableRows[1].split(' | ')[1];
  const indesignCell = tableRows[2].split(' | ')[1];
  assert.equal(linotypeCell, 'Linotype & Tipo');
  assert.equal(indesignCell, 'InDesign & Ofset');

  const idmlSource = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const composed = await composeIdmlStories({
    source: idmlSource,
    replacements: [
      {
        storyId: 'u310',
        paragraphs: [linotypeCell],
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      },
      {
        storyId: 'u320',
        paragraphs: [indesignCell],
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      },
    ],
  });

  const outZip = await JSZip.loadAsync(composed.buffer);
  const story310Xml = await outZip.file('Stories/Story_u310.xml')!.async('string');
  const story320Xml = await outZip.file('Stories/Story_u320.xml')!.async('string');

  assert.ok(story310Xml.includes('<Content>Linotype &amp; Tipo</Content>'));
  assert.ok(!story310Xml.includes('&amp;amp;'));
  assert.ok(story320Xml.includes('<Content>InDesign &amp; Ofset</Content>'));
  assert.ok(!story320Xml.includes('&amp;amp;'));
});
