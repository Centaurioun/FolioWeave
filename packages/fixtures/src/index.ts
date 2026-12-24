import JSZip from 'jszip';
import {
  DesignProfile,
  LayoutArchetype,
  SCHEMA_VERSION,
} from '../../contracts/src/index.ts';

/**
 * Generates synthetic, redistributable binary test fixtures for exercising the IDML and DOCX parsers.
 * NOTE: These are synthetic structural test packages for parser/invariant verification,
 * NOT commercial magazine exports validated inside native Adobe InDesign.
 */

export type SyntheticIdmlVariant =
  | 'minimal-valid'
  | 'two-stories-with-orphan'
  | 'threaded-story'
  | 'broken-ref'
  | 'xxe-attack'
  | 'xxe-late-entity'
  | 'nested-groups-and-master'
  | 'thread-anomalies'
  | 'three-active-stories';

export type SyntheticDocxVariant =
  | 'plain-article'
  | 'simple-article'
  | 'complex-article'
  | 'revisions-and-formatting'
  | 'fidelity-ledger';

/**
 * Fixed DOS-valid ZIP timestamp matching `corpus-fixtures.ts` so repeated
 * synthetic fixture builds produce byte-identical archives and SHA-256 hashes.
 */
export const FIXED_ZIP_DATE = new Date('2026-01-01T00:00:00.000Z');

interface DeterministicZipEntry {
  content: string | Buffer;
  compression: 'STORE' | 'DEFLATE';
}

function createDeterministicZip() {
  const entries = new Map<string, DeterministicZipEntry>();
  return {
    file(
      path: string,
      content: string | Buffer,
      options?: { compression?: 'STORE' | 'DEFLATE' }
    ): void {
      entries.set(path, {
        content,
        compression: options?.compression ?? (path === 'mimetype' ? 'STORE' : 'DEFLATE'),
      });
    },
    async generateAsync(options: { type: 'nodebuffer'; mimeType?: string }): Promise<Buffer> {
      const zip = new JSZip();
      const ordered = [...entries.entries()].sort(([a], [b]) =>
        a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b, 'en')
      );
      for (const [path, entry] of ordered) {
        zip.file(path, entry.content, {
          compression: entry.compression,
          date: FIXED_ZIP_DATE,
          createFolders: false,
        });
      }
      return zip.generateAsync({
        type: options.type,
        ...(options.mimeType ? { mimeType: options.mimeType } : {}),
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });
    },
  };
}

export async function buildSyntheticIdmlBuffer(
  variant: SyntheticIdmlVariant
): Promise<Buffer> {
  const zip = createDeterministicZip();

  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', {
    compression: 'STORE',
  });

  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="designmap.xml" media-type="text/xml"/>
  </rootfiles>
</container>`
  );

  zip.file(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_pstyle_root">
    <ParagraphStyle Self="ParagraphStyle/Baslik_Ana" Name="Baslik_Ana" PointSize="34">
      <Properties>
        <AppliedFont type="string">Fraunces</AppliedFont>
        <Leading type="unit">38</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Spot_Giris" Name="Spot_Giris" PointSize="13">
      <Properties>
        <AppliedFont type="string">Plus Jakarta Sans</AppliedFont>
        <Leading type="unit">18</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="9.5">
      <Properties>
        <AppliedFont type="string">Source Serif 4</AppliedFont>
        <Leading type="unit">13.5</Leading>
      </Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Soru_Etiketi" Name="Soru_Etiketi" PointSize="10">
      <Properties>
        <AppliedFont type="string">Plus Jakarta Sans</AppliedFont>
        <Leading type="unit">14</Leading>
      </Properties>
    </ParagraphStyle>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="u_cstyle_root">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="$ID/[No character style]"/>
    <CharacterStyle Self="CharacterStyle/Vurgu_Italik" Name="Vurgu_Italik" FontStyle="Italic"/>
    <CharacterStyle Self="CharacterStyle/Konusmaci_Kalin" Name="Konusmaci_Kalin" FontStyle="Bold"/>
  </RootCharacterStyleGroup>
  <RootObjectStyleGroup Self="u_ostyle_root">
    <ObjectStyle Self="ObjectStyle/Metin_Sutunu" Name="Metin_Sutunu"/>
    <ObjectStyle Self="ObjectStyle/Kapak_Gorsel_Cercevesi" Name="Kapak_Gorsel_Cercevesi"/>
  </RootObjectStyleGroup>
</idPkg:Styles>`
  );

  zip.file(
    'Resources/Graphic.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Graphic xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Color Self="Color/Paper" Name="Paper" Model="Process" Space="CMYK" ColorValue="0 0 0 0"/>
  <Color Self="Color/Black" Name="Black" Model="Process" Space="CMYK" ColorValue="0 0 0 100"/>
  <Color Self="Color/Terracotta_Vurgu" Name="Terracotta_Vurgu" Model="Process" Space="CMYK" ColorValue="15 78 90 8"/>
  <Color Self="Color/Arsiv_Lapis" Name="Arsiv_Lapis" Model="Process" Space="CMYK" ColorValue="92 70 10 4"/>
</idPkg:Graphic>`
  );

  zip.file(
    'Resources/Fonts.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Fonts xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <FontFamily Self="di39" Name="Fraunces"><Font Self="di40" FontFamily="di39" Name="Fraunces Regular" PostScriptName="FolioWeaveSynthetic-Fraunces-Regular" Status="NotAvailable" FontStyleName="Regular" FontStyleNameNative="Regular" FontType="Unknown" FullName="Fraunces Regular" FullNameNative="Fraunces Regular" PlatformName="FolioWeaveSynthetic" Version="Unknown" WritingScript="0"/></FontFamily>
  <FontFamily Self="di42" Name="Source Serif 4"><Font Self="di43" FontFamily="di42" Name="Source Serif 4 Regular" PostScriptName="FolioWeaveSynthetic-SourceSerif4-Regular" Status="NotAvailable" FontStyleName="Regular" FontStyleNameNative="Regular" FontType="Unknown" FullName="Source Serif 4 Regular" FullNameNative="Source Serif 4 Regular" PlatformName="FolioWeaveSynthetic" Version="Unknown" WritingScript="0"/></FontFamily>
  <FontFamily Self="di45" Name="Plus Jakarta Sans"><Font Self="di46" FontFamily="di45" Name="Plus Jakarta Sans Regular" PostScriptName="FolioWeaveSynthetic-PlusJakartaSans-Regular" Status="NotAvailable" FontStyleName="Regular" FontStyleNameNative="Regular" FontType="Unknown" FullName="Plus Jakarta Sans Regular" FullNameNative="Plus Jakarta Sans Regular" PlatformName="FolioWeaveSynthetic" Version="Unknown" WritingScript="0"/></FontFamily>
</idPkg:Fonts>`
  );

  if (variant === 'xxe-attack') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<Document DOMVersion="19.0" Self="d">&xxe;</Document>`
    );
    return zip.generateAsync({
      type: 'nodebuffer',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
    });
  }

  if (variant === 'xxe-late-entity') {
    const paddingComment = `<!-- ${'A'.repeat(12000)} -->`;
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
${paddingComment}
<!DOCTYPE late [ <!ENTITY late_xxe SYSTEM "file:///etc/hostname"> ]>
<Document DOMVersion="19.0" Self="d"/>`
    );
    return zip.generateAsync({
      type: 'nodebuffer',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
    });
  }

  if (variant === 'minimal-valid') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <Layer Self="u_layer_main" Name="FolioWeave Synthetic" Visible="true" Locked="false" Printable="true"/>
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:MasterSpread src="MasterSpreads/MasterSpread_u_master_A.xml"/>
  <idPkg:Spread src="Spreads/Spread_u101.xml"/>
  <idPkg:Story src="Stories/Story_u201.xml"/>
</Document>`
    );

    zip.file(
      'MasterSpreads/MasterSpread_u_master_A.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="u_master_A">
    <Page Self="u_master_A_page" Name="A-Master" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
  </MasterSpread>
</idPkg:MasterSpread>`
    );

    zip.file(
      'Spreads/Spread_u101.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u101">
    <Page Self="p12" Name="12" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p13" Name="13" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_headline_12" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" ItemLayer="u_layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="72 56 196 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <Rectangle Self="rect_hero_12" ContentType="GraphicType" ItemLayer="u_layer_main" GeometricBounds="220 56 760 540" ItemTransform="1 0 0 1 0 0">
      <Image Self="img_hero_12">
        <Link Self="lnk_12" LinkResourceURI="file:/FolioWeaveSynthetic/Links/kent_hafizasi_portre.tif"/>
      </Image>
    </Rectangle>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Stories/Story_u201.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201" StoryTitle="Kent Hafizasi ve Mekan">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Kent Hafızası, Boşluk ve Bakırköy Kıyıları Üzerine Bir Söyleşi</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Konusmaci_Kalin">
        <Content>Editör: </Content>
      </CharacterStyleRange>
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Yirmi birinci yüzyılda kıyı kentlerinin kıyı şeridiyle kurduğu görsel ve toplumsal ilişki nasıl dönüştü?</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
  } else if (variant === 'two-stories-with-orphan') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u300.xml"/>
  <idPkg:Story src="Stories/Story_u310.xml"/>
  <idPkg:Story src="Stories/Story_u320.xml"/>
  <idPkg:Story src="Stories/Story_uc29.xml"/>
</Document>`
    );

    zip.file(
      'Spreads/Spread_u300.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u300">
    <Page Self="p24" Name="24" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p25" Name="25" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <TextFrame Self="tf_body_25" ParentStory="u320" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 640 780 1140" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <Rectangle Self="rect_portrait_24" ContentType="GraphicType" GeometricBounds="200 48 780 548" ItemTransform="1 0 0 1 0 0">
      <Image Self="img_p24">
        <Link Self="lnk_p24" LinkResourceURI="file:Links/atolye_portre_01.tif"/>
      </Image>
    </Rectangle>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Stories/Story_u310.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u310" StoryTitle="Acilis Baslik ve Spot">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange>
        <Content>Tipografik Ritim ve Basılı Sayfanın Direnci</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Spot_Giris">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Vurgu_Italik">
        <Content>Dijital ekranların sonsuz kaydırma akışına karşı, baskı forması ve forma katlamasının yarattığı fiziksel duraklar üzerine bir inceleme.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );

    zip.file(
      'Stories/Story_u320.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u320" StoryTitle="Ana Govde Metni">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange>
        <Content>Bir dergi sayfasını açtığınızda göz önce boşlukları, ardından sütunların düşey dengesini ve başlığın ağırlık merkezini algılar. Izgara sistemi tasarımcıyı kısıtlamak için değil, tekrarlayan kararları standartlaştırarak yaratıcı müdahaleye alan açmak için vardır.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange>
        <Content>Önceki elli sayıda kullanılan kenar boşluğu oranları incelendiğinde, iç cilt payının dış kenara göre daima 1.35 kat daha geniş bırakıldığı görülür.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );

    zip.file(
      'Stories/Story_uc29.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="uc29" StoryTitle="Eski Sablondan Kalan Yetim Oyku">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange>
        <Content>UYARI: Bu öykü (Self="uc29") eski bir sayı şablonundan kalmıştır ve hiçbir görünür TextFrame tarafından referans alınmamaktadır.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
  } else if (variant === 'three-active-stories') {
    zip.file('designmap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/><idPkg:Spread src="Spreads/Spread_batch.xml"/>
  <idPkg:Story src="Stories/Story_batch_a.xml"/><idPkg:Story src="Stories/Story_batch_b.xml"/><idPkg:Story src="Stories/Story_batch_c.xml"/>
  <idPkg:Story src="Stories/Story_batch_orphan.xml"/>
</Document>`);
    zip.file('Spreads/Spread_batch.xml', `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Spread Self="spread_batch">
  <Page Self="page_batch" Name="1" GeometricBounds="0 0 800 600" ItemTransform="1 0 0 1 0 0"/>
  <TextFrame Self="frame_batch_a" ParentStory="batch_a" GeometricBounds="10 10 390 290" ItemTransform="1 0 0 1 0 0"/><TextFrame Self="frame_batch_b" ParentStory="batch_b" GeometricBounds="10 310 390 590" ItemTransform="1 0 0 1 0 0"/><TextFrame Self="frame_batch_c" ParentStory="batch_c" GeometricBounds="410 10 790 590" ItemTransform="1 0 0 1 0 0"/>
</Spread></idPkg:Spread>`);
    const story = (id: string, title: string, content: string) => `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Story Self="${id}" StoryTitle="${title}">
  <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin"><CharacterStyleRange><Content>${content}</Content></CharacterStyleRange></ParagraphStyleRange>
</Story></idPkg:Story>`;
    zip.file('Stories/Story_batch_a.xml', story('batch_a', 'Batch A', 'Existing active story A.'));
    zip.file('Stories/Story_batch_b.xml', story('batch_b', 'Batch B', 'Existing active story B.'));
    zip.file('Stories/Story_batch_c.xml', story('batch_c', 'Batch C', 'Existing active story C.'));
    zip.file('Stories/Story_batch_orphan.xml', story('uc29', 'Orphan', 'Must remain untouched.'));
  } else if (variant === 'threaded-story') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u401.xml"/>
  <idPkg:Spread src="Spreads/Spread_u402.xml"/>
  <idPkg:Story src="Stories/Story_u500.xml"/>
</Document>`
    );

    zip.file(
      'Spreads/Spread_u401.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u401">
    <Page Self="p30" Name="30" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Page Self="p31" Name="31" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_chain_1" ParentStory="u500" PreviousTextFrame="n" NextTextFrame="tf_chain_2" GeometricBounds="80 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_chain_2" ParentStory="u500" PreviousTextFrame="tf_chain_1" NextTextFrame="tf_chain_3" GeometricBounds="80 640 760 1135" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Spreads/Spread_u402.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u402">
    <Page Self="p32" Name="32" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_chain_3" ParentStory="u500" PreviousTextFrame="tf_chain_2" NextTextFrame="n" GeometricBounds="80 56 760 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Stories/Story_u500.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u500" StoryTitle="Uc Cerceveli Zincirli Deneme">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange>
        <Content>Bu öykü iki farklı forma (Spread_u401 ve Spread_u402) üzerindeki üç ayrı TextFrame (tf_chain_1 -> tf_chain_2 -> tf_chain_3) boyunca zincirlenmiştir (threaded).</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
  } else if (variant === 'nested-groups-and-master') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:MasterSpread src="MasterSpreads/MasterSpread_u_master_A.xml"/>
  <idPkg:Spread src="Spreads/Spread_u600.xml"/>
  <idPkg:Story src="Stories/Story_u_master_folio.xml"/>
  <idPkg:Story src="Stories/Story_u_grouped.xml"/>
  <idPkg:Story src="Stories/Story_u_table_unsupported.xml"/>
</Document>`
    );

    zip.file(
      'MasterSpreads/MasterSpread_u_master_A.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="u_master_A">
    <Page Self="mp1" Name="A-Master" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_master_folio" ParentStory="u_master_folio" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="800 48 825 200" ItemTransform="1 0 0 1 0 0"/>
  </MasterSpread>
</idPkg:MasterSpread>`
    );

    zip.file(
      'Spreads/Spread_u600.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u600">
    <Page Self="p40" Name="40" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <Group Self="grp_outer" ItemTransform="1 0 0 1 0 0">
      <Group Self="grp_inner" ItemTransform="1 0 0 1 0 0">
        <TextFrame Self="tf_nested_caption" ParentStory="u_grouped" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="520 60 580 500" ItemTransform="1 0 0 1 0 0"/>
        <Oval Self="oval_nested_photo" ContentType="GraphicType" GeometricBounds="120 60 500 500" ItemTransform="1 0 0 1 0 0">
          <Image Self="img_nested">
            <Link Self="lnk_nested" LinkResourceURI="file:Links/nested_oval.tif"/>
          </Image>
        </Oval>
      </Group>
    </Group>
    <TextFrame Self="tf_table_holder" ParentStory="u_table_unsupported" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="600 60 780 500" ItemTransform="1 0 0 1 0 0"/>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Stories/Story_u_master_folio.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u_master_folio" StoryTitle="Kalıp Sayfa Numarası">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange><Content>MİZAN &amp; BELLEK · SAYFA #</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );

    zip.file(
      'Stories/Story_u_grouped.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u_grouped" StoryTitle="Grup İçi Kutu Metni">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange><Content>İç içe geçmiş iki Group öğesi içindeki TextFrame metni.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );

    zip.file(
      'Stories/Story_u_table_unsupported.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u_table_unsupported" StoryTitle="Gömülü Tablo Öyküsü">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange>
        <Table Self="tbl_1" HeaderRowCount="1" BodyRowCount="2" ColumnCount="2"/>
        <Content>Tablo içeren karmaşık öykü.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
  } else if (variant === 'thread-anomalies') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u700.xml"/>
  <idPkg:Story src="Stories/Story_u710.xml"/>
  <idPkg:Story src="Stories/Story_u720.xml"/>
</Document>`
    );

    zip.file(
      'Spreads/Spread_u700.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u700">
    <Page Self="p50" Name="50" AppliedMaster="n" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <!-- Non-reciprocal & duplicate target: both tf_a1 and tf_a2 point NextTextFrame to tf_b, while tf_b has PreviousTextFrame="n" -->
    <TextFrame Self="tf_a1" ParentStory="u710" PreviousTextFrame="n" NextTextFrame="tf_b" GeometricBounds="50 50 200 250" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_a2" ParentStory="u710" PreviousTextFrame="n" NextTextFrame="tf_b" GeometricBounds="50 260 200 450" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_b" ParentStory="u710" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="220 50 400 450" ItemTransform="1 0 0 1 0 0"/>
    <!-- Cyclic thread: tf_c1 <-> tf_c2 -->
    <TextFrame Self="tf_c1" ParentStory="u720" PreviousTextFrame="tf_c2" NextTextFrame="tf_c2" GeometricBounds="420 50 550 250" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_c2" ParentStory="u720" PreviousTextFrame="tf_c1" NextTextFrame="tf_c1" GeometricBounds="420 260 550 450" ItemTransform="1 0 0 1 0 0"/>
  </Spread>
</idPkg:Spread>`
    );

    zip.file(
      'Stories/Story_u710.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u710" StoryTitle="Tutarsız Zincir Öyküsü">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange><Content>Karşılıksız ve çoklu hedef içeren zincir.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );

    zip.file(
      'Stories/Story_u720.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u720" StoryTitle="Döngüsel Zincir Öyküsü">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange><Content>Sonsuz döngü içeren zincir.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
  } else if (variant === 'broken-ref') {
    zip.file(
      'designmap.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u900.xml"/>
  <idPkg:Story src="Stories/Story_missing_in_zip.xml"/>
</Document>`
    );

    zip.file(
      'Spreads/Spread_u900.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u900">
    <Page Self="p1" Name="1" AppliedMaster="n" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_dangling" ParentStory="u_nonexistent_story" PreviousTextFrame="n" NextTextFrame="tf_missing_next" GeometricBounds="60 60 400 500" ItemTransform="1 0 0 1 0 0"/>
  </Spread>
</idPkg:Spread>`
    );
  }

  return zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
  });
}

export async function buildNonIdmlZipBuffer(): Promise<Buffer> {
  const zip = createDeterministicZip();
  zip.file('readme.txt', 'Bu standart bir ZIP arşividir, IDML değildir.');
  return zip.generateAsync({ type: 'nodebuffer' });
}

export async function buildSyntheticDocxBuffer(
  variant: SyntheticDocxVariant
): Promise<Buffer> {
  const zip = createDeterministicZip();

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );

  if (variant === 'plain-article') {
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>İstanbul kıyısında yeni eşikler</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">Kıyı belleği, boşluk ve gündelik yaşam üzerine özgün sentetik bir metin.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>İkinci paragraf: taş, su ve kent arasında kurulan ilişki.</w:t></w:r></w:p>
  </w:body>
</w:document>`
    );
  } else if (variant === 'simple-article') {
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Anadolu Modernizminde Brütalist Cepheler ve Işık Kırıcılar</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Subtitle"/></w:pPr>
      <w:r><w:t>1960–1980 Arası Kamu Yapılarında İklimsel Uyarlama ve Betonarme İfadecilik</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Byline"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Yazı: Doç. Dr. Selin Arslan</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Lead"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>Ankara ve İzmir'deki kamu binalarında brüt beton yüzeyler yalnızca yapısal bir tercih değil, güneşin sert açısını iç mekânda yumuşatan birer topoğrafya elemanı olarak tasarlandı.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. Derin Denizlikler ve Gölgeli Koridorlar</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Yirminci yüzyıl ortası mimarlık dergilerinde yayımlanan yarışma projeleri incelendiğinde, cephe derinliğinin sadece plastik bir arayış olmadığı açıkça görülür. Mimarlar, mekanik iklimlendirme sistemlerinin henüz yaygınlaşmadığı bir dönemde yatay ve düşey güneş kırıcılarla doğal havalandırma koridorları ürettiler.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Quote"/></w:pPr>
      <w:r><w:rPr><w:i/></w:rPr><w:t>“Cephe, iç mekânın dışarıya açılan perdesi değil; ışığı terbiye eden derin bir eşiktir.”</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Bugün bu yapıların pek çoğu doğrama değişiklikleri ve cephe kaplamaları nedeniyle özgün gölge oyunlarını yitirmiş durumdadır. Oysa arşiv fotoğrafları, brüt betonun dokusuyla öğle güneşinin kurduğu diyaloğu tüm netliğiyle belgelemektedir.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
    );
  } else if (variant === 'revisions-and-formatting') {
    zip.file(
      'word/footnotes.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="0" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:id="2">
    <w:p><w:r><w:t>İkinci dipnot: Arşiv kutusu 7, belge 19.</w:t></w:r></w:p>
  </w:footnote>
  <w:footnote w:id="99">
    <w:p><w:r><w:t>Bağsız (unlinked) dipnot metni — silinmemeli ve raporlanmalıdır.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`
    );

    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Dizgi ve Revizyon Sadakati Denemesi</w:t></w:r>
    </w:p>
    <!-- Paragraph with deliberate leading/trailing whitespace that must NOT be trimmed -->
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">   Girintili şiir dizesi ve sonunda iki boşluk  </w:t></w:r>
    </w:p>
    <!-- Paragraph with paragraph-level default bold (<w:pPr><w:rPr><w:b/></w:rPr>) and partial run italic -->
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Normal"/>
        <w:jc w:val="both"/>
        <w:rPr><w:b/></w:rPr>
      </w:pPr>
      <w:r><w:t>Birinci cümle düz run içinde. </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>İkinci cümle italik run içinde.</w:t></w:r>
      <w:r><w:footnoteReference w:id="2"/></w:r>
    </w:p>
    <!-- Paragraph with tracked deletion and insertion -->
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>Bu cümlede </w:t></w:r>
      <w:del w:id="10" w:author="Baş Editör" w:date="2026-10-20T09:00:00Z">
        <w:r><w:delText>hatalı eski terim </w:delText></w:r>
      </w:del>
      <w:ins w:id="11" w:author="Baş Editör" w:date="2026-10-20T09:01:00Z">
        <w:r><w:t>doğrulanmış yeni terim </w:t></w:r>
      </w:ins>
      <w:r><w:t>kullanılmıştır.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
    );
  } else if (variant === 'fidelity-ledger') {
    zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/kent" TargetMode="External"/>
  <Relationship Id="rIdPic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/kapak.png"/>
</Relationships>`);
    zip.file('word/media/kapak.png', Buffer.from('synthetic-image-bytes'));
    zip.file('word/footnotes.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="7"><w:p><w:r><w:t>İstanbul dipnotu.</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="88"><w:p><w:r><w:t>Bağlantısız dipnot.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`);
    zip.file('word/endnotes.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="3"><w:p><w:r><w:t>Sonnot kaydı.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`);
    zip.file('word/header1.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Üstbilgi metni</w:t></w:r><w:del w:id="8"><w:r><w:delText>silinen üstbilgi</w:delText></w:r></w:del></w:p></w:hdr>`);
    zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:r><w:t xml:space="preserve">  ŞİİR: Iğdır’da </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>İstanbul 👋</w:t></w:r><w:r><w:tab/><w:br/><w:t>  son</w:t></w:r><w:r><w:footnoteReference w:id="7"/><w:endnoteReference w:id="3"/></w:r></w:p>
    <w:p><w:hyperlink r:id="rIdLink"><w:r><w:rPr><w:b/></w:rPr><w:t>Bağlantı metni</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:ins w:id="1" w:author="Editör" w:date="2026-10-25T10:00:00Z"><w:r><w:t>eklendi</w:t></w:r></w:ins><w:del w:id="2" w:author="Editör"><w:r><w:delText>silindi</w:delText></w:r></w:del></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rIdPic"/></w:drawing><w:t>Şekil 1: Görsel altı.</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hücre A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Hücre B</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Satır 2</w:t></w:r></w:p></w:tc><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç içe</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:ins w:id="4" w:author="Editör"><w:r><w:t>tablo eki</w:t></w:r></w:ins><w:r><w:footnoteReference w:id="7"/><w:drawing><a:blip r:embed="rIdPic"/></w:drawing></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p/>
    <w:p><w:r><w:object><w:control><w:t>Nesne içindeki kaynak metni</w:t></w:control></w:object></w:r></w:p>
    <w:p><w:r><w:sym w:font="Wingdings" w:char="0041"/><w:softHyphen/><w:noBreakHyphen/><w:tab/></w:r></w:p>
  </w:body>
</w:document>`);
  } else {
    // complex-article: interview + table + footnote + embedded drawing reference
    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/baski_atolyesi_01.jpg"/>
</Relationships>`
    );

    zip.file('word/media/baski_atolyesi_01.jpg', Buffer.from('FFD8FFE000104A464946', 'hex'));

    zip.file(
      'word/footnotes.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1">
    <w:p><w:r><w:t>Bkz. İstanbul Matbaacılık Tarihi Arşivi, Defter No: 14, s. 88–92.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`
    );

    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Kurşun Hurufattan Dijital Formaya: Ustalarla Söyleşi</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Byline"/></w:pPr>
      <w:r><w:t>Söyleşi: Kerem Özkan · Fotoğraflar: Deniz Kaya</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Kerem Özkan: </w:t></w:r>
      <w:r><w:t>Tipo baskı tezgâhından ofset ve masaüstü yayıncılığa geçişte sayfa oranları nasıl korundu?</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Orhan Usta: </w:t></w:r>
      <w:r><w:t>Kurşun dizgide her satır arası fiziksel bir metal boşluktu (reglet). Bilgisayara geçtiğimizde de aynı punto ve satır başı disiplinini stil şablonlarına işledik.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Dönem</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Ana Dizgi Tekniği</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Gövde Puntosu</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1975–1992</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Linotype &amp; Tipo</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>10 pt / 12 pt</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1993–2026</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>InDesign &amp; Ofset</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>9.5 pt / 13.5 pt</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r>
        <w:drawing>
          <a:graphic>
            <a:blip r:embed="rIdImg1"/>
          </a:graphic>
        </w:drawing>
      </w:r>
      <w:r><w:t>Şekil 1: Cağaloğlu'ndaki eski hurufat kasaları ve katlama şeması.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
    );
  }

  return zip.generateAsync({ type: 'nodebuffer' });
}

export function buildSampleSourceProofPdfBuffer(): Buffer {
  const pdfContent = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 595 842] /Contents 5 0 R >>
endobj
4 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
5 0 obj
<< /Length 258 >>
stream
BT
/F1 18 Tf
48 770 Td
(KAYNAK PDF PROVASI — ORNEK VERI [DEMO_ONLY]) Tj
/F1 11 Tf
0 -28 Td
(Sayi 48 - Sayfa 24-25: Tipografik Ritim ve Basili Sayfanin Direnci) Tj
0 -20 Td
(Bu PDF kullanici tarafindan saglanan kaynak prova referansini temsil eder.) Tj
ET
endstream
endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000229 00000 n 
0000000297 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
606
%%EOF`;
  return Buffer.from(pdfContent, 'utf8');
}

export function getSampleArchetypes(): LayoutArchetype[] {
  return [
    {
      schemaVersion: SCHEMA_VERSION,
      archetypeId: 'sample-interview-opener',
      label: 'Söyleşi Açılış Forması (Büyük Başlık + Portre)',
      description:
        'Sol sayfada tam boy portre görsel çerçevesi ve başlık bloğu; sağ sayfada iki sütun soru-cevap akışı.',
      sourceEvidence: [
        {
          issueId: 'demo-issue-48',
          pageIndex: 12,
          sourceFileHash: 'DEMO_ONLY',
          spreadId: 'u101',
          note: 'Örnek veri — kullanıcı arşivinden çıkarılmış gerçek kural değildir.',
        },
      ],
      contentRole: 'interview',
      expectedSlots: ['headline', 'byline', 'heroImage', 'lead', 'body'],
      hardConstraints: ['preserve_font_families', 'preserve_folio_geometry'],
      softConstraints: ['image_crop_with_subject_safe_margin', 'adjust_body_frame_within_grid'],
      recommendedColumns: 2,
      adjustableGeometry: true,
      confidence: null,
      status: 'sample-only',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      archetypeId: 'sample-essay-two-col',
      label: 'Deneme / İnceleme İki Sütun Klasik Akış',
      description:
        'Üstte genişletilmiş spot ve ara başlık hiyerarşisi, altta 9.5/13.5 pt iki sütun dengeli metin.',
      sourceEvidence: [
        {
          issueId: 'demo-issue-48',
          pageIndex: 24,
          sourceFileHash: 'DEMO_ONLY',
          spreadId: 'u300',
          note: 'Örnek veri — Faz B Tasarım DNA analizi öncesi şablon örneği.',
        },
      ],
      contentRole: 'essay',
      expectedSlots: ['headline', 'subtitle', 'byline', 'lead', 'heading', 'body', 'pullQuote'],
      hardConstraints: ['preserve_font_families', 'preserve_column_gutter_5mm'],
      softConstraints: ['pullquote_float_outer_column'],
      recommendedColumns: 2,
      adjustableGeometry: true,
      confidence: null,
      status: 'sample-only',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      archetypeId: 'sample-dossier-table-spread',
      label: 'Dosya & Arşiv Tablolu Çalışma Forması',
      description:
        'Dipnotlu ve karşılaştırma tablolu araştırma yazıları için geniş marjlı mizanpaj düzeni.',
      sourceEvidence: [
        {
          issueId: 'demo-issue-47',
          pageIndex: 30,
          sourceFileHash: 'DEMO_ONLY',
          spreadId: 'u401',
          note: 'Örnek veri — Zincirli (threaded) üç çerçeveli akış örneği.',
        },
      ],
      contentRole: 'dossier',
      expectedSlots: ['headline', 'byline', 'body', 'table', 'footnote', 'caption'],
      hardConstraints: ['preserve_table_column_headers', 'preserve_footnote_order'],
      softConstraints: ['caption_align_bottom_grid'],
      recommendedColumns: 2,
      adjustableGeometry: false,
      confidence: null,
      status: 'sample-only',
    },
    {
      schemaVersion: SCHEMA_VERSION,
      archetypeId: 'sample-poetry-single-col',
      label: 'Şiir / Kısa Metin Tek Sütun Geniş Boşluk',
      description:
        'Yüksek beyaz alan oranlı, satır kırma duyarlı tek sütun editoryal sayfa.',
      sourceEvidence: [
        {
          issueId: 'demo-issue-46',
          pageIndex: 44,
          sourceFileHash: 'DEMO_ONLY',
          note: 'Örnek veri',
        },
      ],
      contentRole: 'poetry',
      expectedSlots: ['headline', 'byline', 'body'],
      hardConstraints: ['no_line_wrap_in_verse', 'preserve_font_families'],
      softConstraints: ['optical_vertical_centering'],
      recommendedColumns: 1,
      adjustableGeometry: false,
      confidence: null,
      status: 'sample-only',
    },
  ];
}

export function getSampleDesignProfile(): DesignProfile {
  return {
    schemaVersion: SCHEMA_VERSION,
    profileId: 'profile-demo-mizan',
    version: '0.1.0-sample',
    publicationName: 'Mizan & Bellek — Kültür ve Mimarlık Dergisi (ÖRNEK VERİ)',
    issueLineageCount: 3,
    pageDimensionsMm: {
      width: 210,
      height: 297,
    },
    globalTokens: {
      fontFamilies: ['Fraunces', 'Source Serif 4', 'Plus Jakarta Sans'],
      primaryBodySizePt: 9.5,
      primaryLeadingPt: 13.5,
      swatches: ['Paper', 'Black', 'Terracotta_Vurgu', 'Arsiv_Lapis'],
      columnGrid: '2 Sütun · İç Marj 22mm · Dış Marj 16mm · Sütun Arası 5mm',
    },
    rules: [
      {
        ruleId: 'rule-sample-01',
        category: 'typography',
        title: 'Gövde Metni Punto ve Satır Aralığı Sabiti',
        rationale:
          'Örnek arşivde ana gövde metinleri Source Serif 4 (9.5 pt / 13.5 pt satır aralığı) ile dizilmiştir; taşma durumunda punto küçültülmesi yasaktır.',
        enforcement: 'hard',
        supportCount: 3,
        confidence: null,
        sourceReferences: ['demo-issue-48:p25', 'demo-issue-47:p30'],
        status: 'sample-only',
      },
      {
        ruleId: 'rule-sample-02',
        category: 'folio',
        title: 'Sayfa Numarası ve Bölüm Künyesi Konumu',
        rationale:
          'Alt dış köşe folio alanı (y=802 pt) sabittir; görsel çerçeveleri tam sayfa taşmalı (bleed) olmadıkça bu alana giremez.',
        enforcement: 'hard',
        supportCount: 3,
        confidence: null,
        sourceReferences: ['demo-issue-48:p12', 'demo-issue-48:p24'],
        status: 'sample-only',
      },
      {
        ruleId: 'rule-sample-03',
        category: 'imagery',
        title: 'Söyleşi Açılışlarında Sol Sayfa Portre Dengesi',
        rationale:
          'Söyleşi yazılarında açılış formasının sol sayfası portre görseline ve ana başlığa ayrılır.',
        enforcement: 'soft',
        supportCount: 2,
        confidence: null,
        sourceReferences: ['demo-issue-48:p12'],
        status: 'sample-only',
      },
    ],
    archetypes: getSampleArchetypes(),
    isSampleData: true,
  };
}
