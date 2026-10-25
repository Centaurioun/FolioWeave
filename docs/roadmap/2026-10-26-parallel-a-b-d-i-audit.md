# FolioWeave A/B/D/I Paralel Görev Denetimi

## 26.10.2026 — Paralel A/B/D/I teslim ve görev kapanışı denetimi

**Doğrulanan gerçek:** A (#17), B (#18), D (#20), I (#19) paralel geliştirme PR'ları `main`e **merge edildi**. A için bu *sentetik native sözleşme ve test* teslimidir; gerçek belge açma/metadata/prova testlerinin tamamı değildir. Ayrıca F (#21), G (#22) ve tarayıcı E2E (#24) PR'ları da merge edilmiştir.

| Grup | Merge edilmiş kapsam | 68 ana görev ağacında kanıtla kapananlar | Açık sınır |
|---|---|---|---|
| A | [PR #17](https://github.com/Centaurioun/FolioWeave/pull/17): synthetic G1 native oracle altyapısı; ayrıca PR #8, #9, #11–13 ve taslak [PR #33](https://github.com/Centaurioun/FolioWeave/pull/33) JXA geçidi | **0/9** | Gerçek IDML→InDesign belge açma, Story/frame host kanıtı, wrong-target ve kaynak SHA pilotu yok |
| B | [PR #18](https://github.com/Centaurioun/FolioWeave/pull/18): affine, nested groups, page polygon/gutter, konservatif geometri | **1/5 — #10** | Native–IDML eşleştirme, gerçek golden corpus, görsel diff yok |
| D | [PR #20](https://github.com/Centaurioun/FolioWeave/pull/20): DOCX run ledger, tablolar, notlar, revizyonlar, görsel kaydı | **1/8 — #27** | Native round-trip ve Word içeriği yerleştirme yok |
| I | [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19): Composer recovery/fault injection, README ve Vite; [PR #24](https://github.com/Centaurioun/FolioWeave/pull/24): chunk/E2E | **3/6 — #58, #62, #63** | Native eşzamanlı yazım, gerçek backup/şifreleme, harici AI gizlilik kabulü ayrı |

**Durum:** Toplam 68 ana görevden **5'i kaynak ve mevcut kabul ölçütleriyle kanıtlanmış** olarak işaretlendi; diğer 63'ü açık/kısmi. Biten paralel mühendislik paketleri ayrıca korunur. Canlı InDesign'da belge açma, kaydetme, dizgi veya PDF üretimi tamamlandı diye gösterilmez.

- [x] **#10** — Affine/grup koordinat zinciri, rotasyon/shear, transformed polygon, gutter crossing, synthetic nested groups/master testleri mevcut. Yalnızca sentetik geometri kapanışı; native doğruluk #11 kapsamında açık. Kanıt: [PR #18](https://github.com/Centaurioun/FolioWeave/pull/18).
- [x] **#27** — DOCX ledger accepted-view politikası: eklemeler accepted text'te ve revizyon kaydında; silmeler sadece revizyon kanıtında. Karmaşık içerik Composer'da review-required. Kanıt: [PR #20](https://github.com/Centaurioun/FolioWeave/pull/20).
- [x] **#58** — Mevcut Composer için 14 gerçek store restart/fault boundary testi; duplicate/replay, corruption ve kaynak değişmezliği. Native yazma kilidi ayrı #59 görevidir. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19).
- [x] **#62** — PR #19 Vite ESM __dirname uyarısını düzeltti; PR #24 chunk'ı 521.02 kB→255.72 kB ölçerek küçülttü ve E2E doğruladı. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19), [PR #24](https://github.com/Centaurioun/FolioWeave/pull/24).
- [x] **#63** — README ve Composer tasarım belgeleri PR #15'teki çoklu makale/IDML türevi, yapısal QC, native sınırlarıyla uyumlu hale getirildi. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19).


## Kalan açık kabul koşulları

**A**: Üretilen IDML'nin Adobe InDesign'da açılması ve read-only story/frame metadata henüz gerçek belgeyle doğrulanmadı; PR #33 sıfır açık belge durumunda MCP/JXA sorgusunu kanıtlıyor.

**B**: #10 sentetik mühendislik ölçütlerini karşıladı; native karşılaştırma #11, 3–5 gerçek sayı #12, master override native fark #13 ve görsel fark #14 açık.

**D**: #27 accepted-view revizyon politikasını karşıladı; #23–26/#28/#30 kompleks içerik ledger olarak modellenmiş olsa da native round-trip yok. #29 da native yetki gerektiriyor.

**I**: #58 tamamlanması uygulanan Composer store sınırları içindir; #59 ayrı native concurrency, #60 yedekleme/şifreleme ve #61 koşullu harici AI retention tamamlanmadı. #62 PR #19 ve #24 ile kapandı; #63 PR #19 ile kapandı.

## Geliştirme ve kabul ayrımı

Başlatılan dört paralel geliştirme paketi tamamlanmış ve ana dala alınmıştır; A/B/D/I ürün akışlarının tümü bu yüzden tamamlanmış sayılmaz. Yapılan işler **yeniden yapılmaz**; kalan alt kabul kanıtları tamamlanır. Yeni iş veya host eylemi bu kanıt denetimi kapsamında yapılmamıştır.
