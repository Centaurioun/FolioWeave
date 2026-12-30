const parts: Record<string, string> = {
  body: 'Ana metin', styles: 'Stiller', comments: 'Yorumlar', footnotes: 'Dipnotlar',
  endnotes: 'Sonnotlar', header: 'Üstbilgi', footer: 'Altbilgi', package: 'Belge dosyaları',
};
const names: Record<string, string> = {
  comment: 'Yorum', comment_anchor: 'Yorum işareti', comment_range: 'Yorum aralığı',
  text_box: 'Metin kutusu', external_content: 'Harici içerik', embedded_object: 'Gömülü nesne',
  legacy_graphic: 'Eski biçimli grafik', content_control: 'İçerik denetimi', smart_tag: 'Akıllı etiket',
  custom_xml: 'Özel XML', tracked_move: 'İzlenen taşıma', deletion: 'İzlenen silme', insertion: 'İzlenen ekleme',
  tracked_format: 'İzlenen biçim değişikliği', deleted_text: 'Silinen metin', deleted_field: 'Silinen alan',
  numbering: 'Liste veya numaralandırma', symbol: 'Özel simge', positioned_tab: 'Konumlu sekme',
  hidden_text: 'Gizli metin', ruby: 'Okunuş açıklaması', field: 'Dinamik alan', field_boundary: 'Alan sınırı',
  field_instruction: 'Alan kodu', hyperlink: 'Bağlantı', footnote: 'Dipnot bağlantısı', endnote: 'Sonnot bağlantısı',
  table: 'Tablo', drawing: 'Çizim veya görsel', note_marker: 'Not işareti', page_number: 'Sayfa numarası',
  alternate_content: 'Alternatif gösterim', equation: 'Denklem', equation_paragraph: 'Denklem paragrafı',
  header_reference: 'Üstbilgi bağlantısı', footer_reference: 'Altbilgi bağlantısı', note_separator: 'Not ayırıcı',
  namespace: 'Tanımsız Word biçimi', superscript: 'Üst simge', subscript: 'Alt simge',
  vertical_position: 'Dikey karakter konumu', nested_text: 'İç içe metin', layout_break: 'Sayfa veya sütun sonu',
  unassigned_text: 'Paragraf dışındaki yazı', unmapped_block: 'Eşlenemeyen blok',
  source_text_mismatch: 'Kaynak ile aktarılan metin farklı', source_block_count: 'Blok sayısı farklı',
  note_definition: 'Not metni', separate_story: 'Ayrı metin alanı', ambiguous_style: 'Yinelenen stil',
  style_cycle: 'Çözülemeyen stil ilişkisi', inherited_numbering: 'Stilden gelen numaralandırma',
  inherited_vertical_position: 'Stilden gelen üst veya alt simge', inherited_hidden_text: 'Stilden gelen gizli metin',
  attachment: 'Ek dosya', active_content: 'Makro veya etkin içerik', bibliography: 'Kaynakça',
};
export function editorialFindingLabel(row: { kind: string; part: string; count: number; positions: number[] }) {
  const location = row.positions.length ? ' · İlk kaynak blokları ' + row.positions.join(', ') : '';
  return (parts[row.part] ?? 'Belge') + ' · ' + (names[row.kind] ?? 'Elle incelenecek öğe') + ' (' + row.count + ')' + location;
}
