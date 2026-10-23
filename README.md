# FolioWeave Studio (Faz A & A.5 — Yapısal Denetçi, DOCX Ayrıştırıcı, Sayı Planlayıcı ve Gerçek Belge Güvenilirliği)

**FolioWeave Studio**, dergi tasarım ekiplerinin geçmiş InDesign (`.idml`) sayılarından yapısal mizanpaj kalıplarını incelemesini, yeni sayı için gelen Word (`.docx`) yazmalarını kayıp muhasebesiyle ayrıştırmasını ve şema doğrulamalı bir sayı planı (`VersionedIssuePlan`) hazırlamasını sağlayan editoryal üretim çalışma alanıdır.

---

## 1. Faz A & A.5 Kapsamında Gerçekten Uygulanan Özellikler

- **Güçlendirilmiş ZIP ve XML Güvenlik Katmanı (`packages/idml-core`, `packages/docx-core`)**:
  - **Ön-Açılım (Pre-Decompression) Ham ZIP Merkezi Dizin Denetimi**: `JSZip.loadAsync` çağrılmadan önce ham ZIP Merkezi Dizin (Central Directory `0x06054b50` ve `0x02014b50`) başlıklarını tarayarak Zip-Slip yol aşımı (`..`, `.`, `/`, `\`), girdi sayısı sınırı, tekil/toplam açılmış boyut sınırı ve aşırı sıkıştırma oranı (Zip-Bomb) kontrollerini bellek tahsisi öncesinde uygular.
  - **`checkCRC32: false` + Sınırlandırılmış Akış (Bounded Stream) Açılımı**: `JSZip.loadAsync(buffer, { checkCRC32: false })` ile erken tam açılımı engeller; her girdiyi `internalStream('nodebuffer')` üzerinden parça parça açarken anlık boyut ve sıkıştırma oranını denetler.
  - **Tam Belge XML DTD / XXE Taraması**: 8192 bayt ötesinde yer alsa bile tüm `.xml` ve `.rels` içeriklerinde `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT` ve `<!ATTLIST` bildirimlerini reddeder.
- **Gerçek `.idml` ZIP/XML Yapısal Denetçisi (`packages/idml-core`)**:
  - `designmap.xml`, `Spreads/*.xml`, `MasterSpreads/*.xml`, `Stories/*.xml`, `Resources/Styles.xml`, `Resources/Graphic.xml` ve `Resources/Fonts.xml` bileşenlerini ayrıştırır.
  - **İç İçe Grup (`<Group>`) Çerçeve Taraması**: `<Spread>`, `<Page>` ve iç içe geçmiş `<Group>` öğeleri altındaki `<TextFrame>`, `<Rectangle>`, `<Oval>` ve `<Polygon>` çerçevelerini özyinelemeli olarak bulur; `parentGroupId`, `nestingDepth` ve `resolutionConfidence` alanlarını kaydeder.
  - **Belge Forması (`document-spread`) vs. Kalıp Sayfa (`master-spread`) Ayrımı**: Yalnızca `MasterSpreads/*` üzerinde referans alınan öyküleri `storyContext: 'master-spread-only'` (`isActive: false`, `MASTER_SPREAD_ONLY_STORY`) olarak işaretler; hiçbir çerçevede kullanılmayan öyküleri (`Self="uc29"` vb.) **Yetim Öykü (`ORPHAN_STORY`)** olarak ayırır.
  - **Tam Metin Zinciri (Thread) Doğrulaması**: Kırık (`BROKEN_THREAD_LINK`), karşılıksız (`NON_RECIPROCAL_THREAD`), çoklu hedefli (`DUPLICATE_THREAD_TARGET`) ve döngüsel (`THREAD_CYCLE_DETECTED`) metin zincirlerini tespit eder; güvenli düzenlenebilir olmayan öyküleri `editSafety: 'unsupported-read-only'` olarak işaretleyip `validateStoryTarget` içinde koruma altına alır.
- **Gerçek `.docx` İçerik ve Kayıp Muhasebesi Ayrıştırıcısı (`packages/docx-core`)**:
  - Kaynak metin boşluklarını (`xml:space="preserve"` dahil) sessizce kırpmadan (`.trim()` uygulamadan) ve paragraf sırasını (`block-1`, `block-2`, ...) bozmadan korur.
  - **İzlenen Değişiklikler (Track Changes `w:ins` / `w:del`)**: Silinen metinleri (`w:delText`) asla ana paragraf metnine karıştırmaz; ekleme ve silmeleri yazar/tarih bilgisiyle `segment.revisions` altında ayrı ayrı raporlar.
  - **Çift Yönlü Dipnot Bağlantısı ve Bağsız Dipnot Muhasebesi**: Gövde paragraflarında `referencedFootnoteIds`, dipnot bloklarında `footnoteId` ve `parentBlockId` bağlantılarını kurar; `word/footnotes.xml` içindeki referanssız dipnotları kaybetmeden `unlinkedFootnotesCount` ile raporlar.
  - **Paragraf vs. Run Biçimlendirme Ayrımı**: Paragraf düzeyi varsayılan biçimlendirmeyi (`<w:pPr><w:rPr>`) `paragraphFormatting` altında tutar; satır içi kısmi biçimlendirmeyle (`inlineFormatting.isPartialRunFormatting`) karıştırmaz.
- **Örnek Veri Kirliliğinden Arındırılmış Proje Başlatma (`src/server/repository.ts`)**:
  - Yeni oluşturulan gerçek kullanıcı projeleri (`isSampleData: false`) tamamen boş bir `DesignProfile` (`rules: []`, `archetypes: []`, `pageDimensionsMm: null`) ile başlar; sentetik örnek derginin kuralları veya arketipleri gerçek projelere asla kopyalanmaz.

---

## 2. Güvenlik ve Dağıtım Sınırları (Önemli)

- **Tek Kullanıcılı Özel Geliştirme Kapsamı**: Bu uygulama şu anda **kimlik doğrulama (authentication) içermez** ve dosyaları sunucu belleğinde **geçici (`ephemeral-in-memory`)** olarak tutar.
- **Genel İnternete Açılmamalıdır**: Kimlik doğrulama, yetkilendirme ve kalıcı şifreli depolama eklenmeden çok kullanıcılı veya herkese açık (public) bir ortamda dağıtılmamalıdır.
- **Gizlilik ve Git Hijyeni**: Yayımlanmamış gerçek `.docx` yazmaları, ticari dergi `.indd`/`.idml` arşivleri, lisanslı fontlar ve API anahtarları asla Git geçmişine eklenmemelidir.

---

## 3. Çalıştırma, Doğrulama ve Yerel Gerçek Arşiv Testi

```bash
# Bağımlılıkları yükle
npm ci

# Geliştirme sunucusunu başlat (http://localhost:3000)
npm run dev

# Otomatik birim, güvenlik ve sözleşme testlerini çalıştır
npm test

# TypeScript tip kontrolü
npm run lint

# Üretim derlemesi
npm run build
```

### Yerel Özel Dergi Arşivi ile Test (`tests/fixtures/local-private/`)
Gerçek dergi `.idml` ve `.docx` dosyalarınızı Git'e eklemeden yerel olarak test etmek için:
1. Dosyalarınızı `tests/fixtures/local-private/` dizinine kopyalayın (bu dizin `.gitignore` tarafından dışlanmıştır).
2. `npm test` komutunu çalıştırın (`tests/local-corpus.test.ts` bu dizindeki tüm `.idml` ve `.docx` dosyalarını özel metinleri terminale yazdırmadan yapısal olarak denetler).
