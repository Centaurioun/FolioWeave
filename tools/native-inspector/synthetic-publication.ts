import assert from 'node:assert/strict';
import JSZip from 'jszip';

const dated = { createFolders: false, date: new Date('2020-01-01T00:00:00Z') };
const buffer = (doc: JSZip) => doc.generateAsync({ type: 'nodebuffer' });
const storyFile = (id: number) => 'Stories/Story_u' + (200 + id) + '.xml';
const spreadFile = (id: number) => 'Spreads/Spread_u' + (100 + id) + '.xml';

async function secondArticle(source: Buffer) {
  const doc = await JSZip.loadAsync(source);
  const xml = await doc.file('word/document.xml')!.async('string');
  const paragraphs = [
    'Kıyı boyunca', 'İkinci yazının ilk paragrafı.', 'Gökyüzü, şehir ve çığlık.',
    'Öğle ışığında birkaç kuş göründü.', 'Rüzgâr dindiğinde yolculuk bitti.',
  ];
  const body = paragraphs.map(p => '<w:p><w:r><w:t>' + p + '</w:t></w:r></w:p>').join('');
  doc.file('word/document.xml', xml.replace(/<w:body>[\s\S]*?<\/w:body>/, '<w:body>' + body + '</w:body>'), dated);
  doc.remove('word/footnotes.xml');
  doc.remove('word/endnotes.xml');
  doc.remove('word/_rels/endnotes.xml.rels');
  for (const [name, pattern] of [
    ['word/_rels/document.xml.rels', /<Relationship [^>]*(?:(?:foot|end)notes|hyperlink)[^>]*\/>/g],
    ['[Content_Types].xml', /<Override [^>]*(?:foot|end)notes[^>]*\/>/g],
  ] as const) doc.file(name, (await doc.file(name)!.async('string')).replace(pattern, ''), dated);
  return buffer(doc);
}

function slotStory(xml: string, page: number) {
  const marker = page === 3 ? 'CONTENTS' : 'ARTICLE_' + page;
  const range = '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">' +
    '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">' +
    '<Content>[[FOLIOWEAVE_' + marker + ']]</Content></CharacterStyleRange></ParagraphStyleRange>';
  return xml.replace('Self="u201"', 'Self="u' + (200 + page) + '"')
    .replace(/<ParagraphStyleRange [\s\S]*<\/ParagraphStyleRange>/, range);
}

async function publicationTemplate(source: Buffer) {
  const doc = await JSZip.loadAsync(source);
  const first = await doc.file(spreadFile(1))!.async('string');
  const blank = await doc.file(spreadFile(2))!.async('string');
  const story = await doc.file(storyFile(1))!.async('string');
  const map = await doc.file('designmap.xml')!.async('string');
  for (const page of [1, 2, 3]) {
    doc.file(storyFile(page), slotStory(story, page), dated);
    if (page === 1) continue;
    const spread = first.replace(/<Rectangle [\s\S]*?<\/Rectangle>/, '')
      .replace('Self="u101"', 'Self="u' + (100 + page) + '"')
      .replace('Self="p1" Name="1"', 'Self="p' + page + '" Name="' + page + '"')
      .replaceAll('tf_article_1', 'tf_article_' + page).replace('ParentStory="u201"', 'ParentStory="u' + (200 + page) + '"');
    doc.file(spreadFile(page), spread, dated);
  }
  doc.file(spreadFile(4), blank.replace('Self="u102"', 'Self="u104"').replace('Self="p2" Name="2"', 'Self="p4" Name="4"'), dated);
  const extra = [3, 4].map(id => '<idPkg:Spread src="' + spreadFile(id) + '"/>').join('') +
    [2, 3].map(id => '<idPkg:Story src="' + storyFile(id) + '"/>').join('');
  const updated = map.replace('<idPkg:Story ', extra + '<idPkg:Story ');
  assert.notEqual(map, updated);
  doc.file('designmap.xml', updated, dated);
  return buffer(doc);
}

export async function publicationInputs(word: Buffer, template: Buffer) {
  const reference = await JSZip.loadAsync(template);
  const story = await reference.file(storyFile(1))!.async('string');
  reference.file(storyFile(1), story.replace('Başlık Yer Tutucusu', 'Önceki sayının açılışı'), dated);
  return {
    'second.docx': await secondArticle(word),
    'opening.idml': template,
    'previous.idml': await buffer(reference),
    'template.idml': await publicationTemplate(template),
  };
}
