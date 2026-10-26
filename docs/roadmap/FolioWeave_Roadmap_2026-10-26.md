# FolioWeave Studio — Kanıta Dayalı Geliştirme Ağacı

> 25.10.2026 · Referans: `main@ab1cde5c8a04a6f3031b06d4a31882d434ed946a` · PR #15 squash merge sonrası.

> Not: `[x]` yalnızca mevcut görevin kapanış kabul ölçütüne göre doğrulanan işleri ifade eder. **26.10.2026 güncel durum: 68 ana görevden 6'sı kanıtlı tamamlandı (62 açık/kısmi); #02 yalnızca sentetik fixture kapsamında kapanmıştır.** **P:** paralel uygun; **S:** seri; **D:#** ön koşul; **A:** ayrı kullanıcı yetkisi; **C:** kanıt/ürün gereksinimi varsa.


## 26.10.2026 — Güncel tikli ağaç: PR #38 merge sonrası (önceki tarihli özetlerin yerine geçer)

**Ana görev sayısı:** **6/68 doğrulandı**, **62/68 açık** (32 kısmi, 30 yapılmadı/kanıtlanmadı).
Bu özet, aşağıdaki önceki **5/68** ve eski native **NOT VERIFIED** ifadelerini tarihî durum olarak günceller; eski raporlar silinmemiştir.

- [x] **#02 — Salt okunur native Story/TextFrame/sayfa/stil denetçisi:** [PR #38](https://github.com/Centaurioun/FolioWeave/pull/38) squash-merged (`main@bcd9e90`); InDesign 2026 ile **iki gerçek sentetik INDD** oluşturma/kaydetme/metadata doğrulama, 66 kayıt, bağımsız ön/son hash, strict kontrat PASS. Kapanış **yalnızca sentetik fixture** kapsamındadır.
- [ ] **#01 — Üretilmiş IDML uyumluluğu:** sentetik tek-değişkenli türev InDesign'da açıldı; tam üretilen ZIP baytlarının ayrı açılması ve gerçek dergi uyumluluğu **kısmi**.
- [ ] **#03 — Native host köprüsü:** panelsiz AppleEvent/ExtendScript gerçek hostta çalıştı; canlı çoklu belge/wrong-target ve geniş native mutasyon kapsamı hâlâ **kısmi**.
- [ ] **#04–#05 — Hibrit Nutria/Zach/Audit seçimi:** bağımsız kod araştırmaları yapıldı; ortak host koşullarında eş ölçümlü pilot ve kabul edilmiş backend ADR **açık**. Argon'un hibrit görüşü kabul edilmiş uygulama sayılmıyor.
- [ ] **#06–#09 — DOCX yerleştirme, editlenebilir gerçek sayı INDD, PDF prova, native kurtarma:** gerçek yayın akışında **açık**. #09 kısmen hazır.
- [ ] **#23–#26/#28 — DOCX karmaşık içerik hazırlığı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39) kodu hazır fakat **açık/merge edilmemiş** ve native round-trip yapılmadı.
- [ ] **#31 — Makale sınıflandırması:** [PR #34](https://github.com/Centaurioun/FolioWeave/pull/34) açık, **kısmi**.
- [ ] **#50/#51 — Recovery UI ve tarayıcı E2E:** [PR #36](https://github.com/Centaurioun/FolioWeave/pull/36) açık; ana görev kabulü **kısmi**.
- [ ] **#54 — FolioWeave servislerini MCP olarak sunma:** [PR #37](https://github.com/Centaurioun/FolioWeave/pull/37) açılmış, iki read-only STDIO araç doğrulanmış; merge edilmedi, **kısmi**.
- [ ] **#56 — MCP yetki katmanı:** [PR #33](https://github.com/Centaurioun/FolioWeave/pull/33) Draft, native salt-okunur alt küme; tam katalog politikası tamamlanmadı.
- [ ] **#59–#61 — Native eşzamanlılık, yedekleme ve AI gizliliği:** [PR #35](https://github.com/Centaurioun/FolioWeave/pull/35) açık, testli altyapı var; ana görevler **kısmi**; native host-lock acceptance ve platform encryption/retention sınırları açık.
- [x] **Önceden kapanan ana görevler:** #10 [PR #18](https://github.com/Centaurioun/FolioWeave/pull/18), #27 [PR #20](https://github.com/Centaurioun/FolioWeave/pull/20), #58/#62/#63 [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19) ve [PR #24](https://github.com/Centaurioun/FolioWeave/pull/24).
- **Diğer açık PR:** [#10](https://github.com/Centaurioun/FolioWeave/pull/10) eski Story-binding onay değişikliği; mevcut `main` ile çakışmalı, görev kapanışı sayılmıyor.

**Kanıt sınırı:** Başarılı CI, sentetik test veya PR'ın açılmış olması native dergi yerleştirme/baskı kabulü değildir. PR #33 üzerindeki bu dosyalar henüz `main` dalında değildir. Güncel kaynak `main@bcd9e90`, çalışma ağacı `integration/nutria-mcp-gateway-2026-10-25` dalında tutulur.

## PR #33 — 26.10.2026 kanıtlı MCP ara durum

> Ana A–J / #01–#68 görevleri aynen korunmuştur. Bu kayıt **ana görev kapanışı değildir**: #03 / #54 / #56 için kabul ölçütleri henüz bütünüyle karşılanmadığından ana checkbox'lar `[ ]` kalır. Mevcut kaynak `main@1ab5b96abd8ce565210e3386410977fe9badfeae`; son PR kanıtı [956aba7](https://github.com/Centaurioun/FolioWeave/commit/956aba7d0765ecdee6edafabe8685e324b8ed634), [PR #33](https://github.com/Centaurioun/FolioWeave/pull/33) (draft, CI başarılı).

**Doğrulanmış kapsam:** 197 araç katalogda, 2 gateway izinli, 193 onay/politika bekliyor, 2 genel script aracı reddediliyor. **Yalnızca `document_listOpen` gerçek hostta başarılı; `font_list` canlı çağrısı hata verdi.** 197 handler'dan 4'ü kaynak düzeyinde incelendi. Tam native belge/INDD üretimi doğrulanmadı.

- [x] **MCP-01** — Nutria 1.6.1 / upstream 26b01ad sabitlendi; build ve 197 araç kataloğu doğrulandı
  - Kanıt/durum: PR #33, commits 31af699 and 956aba7
- [x] **MCP-02** — MCP → WebSocket → JXA → InDesign bağlantısı salt-okunur document_listOpen ile doğrulandı (0 açık belge)
  - Kanıt/durum: PR #33, commit 31af699; operator live runtime report
- [x] **MCP-03** — script_run ve document_save native dispatch öncesi reddedildi; yetkisiz WebSocket istemcisi HTTP 401 aldı
  - Kanıt/durum: PR #33, commit 31af699; operator live runtime report
- [x] **MCP-04** — font_list için gateway izin kuralı ve native script SHA-256 koruması eklendi (kod/test teslimi)
  - Kanıt/durum: PR #33, commit 956aba7; code and test evidence only
- [ ] **MCP-05** — font_list için gerçek runtime hata nedeni güvenli ve redakte edilmiş tanı kaydıyla belirlenip başarılı yanıt doğrulanmalı
  - Kanıt/durum: Last live call reported an error; detailed error was not retained
- [ ] **MCP-06** — 197 tool handler'ının kaynak düzeyinde semantik incelemesi; yalnızca 4 handler incelendi
  - Kanıt/durum: 193 pending, 2 refused, 2 gateway-allowlisted; 1/2 has successful live result
- [ ] **MCP-07** — Typed hedef çözümleme, tek kullanımlık onay ve asıl belgeyi koruyan türev/çıktı politikası native yürütmeyle bağlanmalı
  - Kanıt/durum: Blocked; no broad execution approval
- [ ] **MCP-08** — Yazma/export için yalnızca ayrı yetkilendirilmiş sentetik test türevlerinde gerçek pilot ve provenance
  - Kanıt/durum: Not authorized or performed
- [ ] **MCP-09** — Upstream npm audit 22 bulgu (11 runtime, 1 kritik) için güvenlik değerlendirmesi/düzeltme kararı
  - Kanıt/durum: Last audit reported by local operator; not remediated

**Açık kritik yol:** font_list tanısı → handler'ların kaynak düzeyinde denetimi → typed yetki/target policy → bağımsız onaylı sentetik türev testi. Hiçbirini mevcut başarıya dayanarak otomatik tamamlanmış sayma.

## 26.10.2026 — Goal D beş paralel alt ajanın teslimi ([PR #39](https://github.com/Centaurioun/FolioWeave/pull/39))

**Doğrulama:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39) açık, merge edilmedi; son commit `1dfc1c4e5f16df65ddc082d47542ecf56aae3b21` ve son-head GitHub CI/GitGuardian başarılı. Beş ayrı hazırlık modülü + testleri, önceki DOCX Content Ledger'ı yeniden yazmadan entegre edildi. PR raporu 446 yerel test, lint/build başarısı ve altı Builder–Critic döngüsü sonunda 91/100 READY **yalnızca offline hazırlık** kapsamını bildiriyor.

- [ ] **#23 — Ana görev kısmi:** run-fidelity.ts: exact UTF-16/code-point range and source coverage mapping; no native round-trip. Hazırlık tamam, native kabul/round-trip henüz yapılmadı.
- [ ] **#24 — Ana görev kısmi:** table-preparation.ts: nested table and merge preparation with deterministic order checks; no native placement. Hazırlık tamam, native kabul/round-trip henüz yapılmadı.
- [ ] **#25 — Ana görev kısmi:** note-preparation.ts: footnote/endnote resolution and ambiguous/orphan reporting; no native placement. Hazırlık tamam, native kabul/round-trip henüz yapılmadı.
- [ ] **#26 — Ana görev kısmi:** reference-preparation.ts: restricted hyperlink and field-reference mapping; no native round-trip. Hazırlık tamam, native kabul/round-trip henüz yapılmadı.
- [ ] **#28 — Ana görev kısmi:** media-preparation.ts: embedded media references, SHA-256, caption candidates and rights evidence; no native image placement. Hazırlık tamam, native kabul/round-trip henüz yapılmadı.

**Açık kritik bağımlılık:** Goal A'nın güvenli native belge/Story yerleştirmesi ve gerçek türev üzerinde ölçülen doğrulama. PR #39'un başarılı olması bu kanıtın yerine geçmez. PR #39 ayrıca gözden geçirilip merge edilmedikçe `main` geliştirme tabanı değişmemiş sayılır.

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

## Tamamlanan temel (yeniden yapılmaz)

- [x] **BASE-1** IDML/DOCX parser, temel ZIP/XML güvenliği — PR #4–#14 ve main
- [x] **BASE-2** Yerel proje/veri/artifact kalıcılığı — PR #14
- [x] **BASE-3** Tek issue için çoklu Story IDML kompozisyonu — PR #15
- [x] **BASE-4** Yapısal QC, deterministik ZIP ve crash-recovery — PR #15, 281/281 test

## Geliştirme ağacı (68 ana görev — 6 tamamlandı, 62 açık/kısmi)

### A. Adobe InDesign entegrasyonu (9 görev)
> Gerçek native bağlantı, belge kimliği ve düzenlenebilir çıktı

- [ ] **#01 · P0 · S A** — Üretilen IDML türevini gerçek InDesign’da açıp uyumluluğunu doğrula  
  - Kapanış kanıtı: Açılış sonucu, uyarılar ve kaynak/türev SHA kayıtlı. (Şimdiki durum: kısmi — tek-değişkenli sentetik IDML türevi açıldı, üretilmiş ZIP ve gerçek sayı uyumluluğu kanıtlanmadı)
- [x] **#02 · P0 · S D:#1 A** — Salt okunur native Story, TextFrame, sayfa ve stil denetçisi  
  - Kapanış kanıtı: Belge kimliği doğrulanmış native metadata JSON çıktısı. (Şimdiki durum: doğrulandı — sentetik INDD kapsamı; gerçek dergi akışı ayrıca açık)
- [ ] **#03 · P0 · S D:#1,#2 A** — Kapsamı sınırlandırılmış UXP/ExtendScript köprüsünün gerçek host testi  
  - Kapanış kanıtı: Yanlış hedef reddi ve kaynak değişmezliği gösterilmiş. (Şimdiki durum: kısmi)
- [ ] **#04 · P1 · S D:#2,#3 A** — Nutria, Zach ve özel adapter için eş koşullu native pilot  
  - Kapanış kanıtı: Üç aday için aynı ortamda ölçülmüş güvenlik ve kapsam matrisi. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#05 · P1 · S D:#4** — Native backend seçimi ve karar kaydı (ADR)  
  - Kapanış kanıtı: Kazanan, ikinci seçenek, sınırlamalar ve çıkış planı belgeli. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#06 · P1 · S D:#5,#23,#30 A** — Yetkili DOCX→native türev yerleştirme  
  - Kapanış kanıtı: Yalnızca onaylı Story’ye yazım ve kaynak SHA değişmezliği. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#07 · P1 · S D:#6 A** — Gerçek düzenlenebilir INDD türevi kaydetme  
  - Kapanış kanıtı: INDD açılıp düzenlenebiliyor; kaynak korunuyor. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#08 · P1 · S D:#6 A** — InDesign kaynaklı PDF prova dışa aktarımı  
  - Kapanış kanıtı: PDF+host sürümü+export preset+hash kanıtı var. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#09 · P1 · S D:#6,#58 A** — Native timeout, kilit, yanlış hedef ve crash kurtarma  
  - Kapanış kanıtı: Belirsiz sonuç sessizce tekrar yürütülmüyor. (Şimdiki durum: kısmi)

### B. Geometri ve sayfa doğruluğu (5 görev)
> Gerçek sayfa koordinatları ile IDML yapısal geometrisi

- [x] **#10 · P0 · P** — Affine geometri, grup zinciri, dönüşümler ve çoklu sayfa aidiyeti  
  - Kapanış kanıtı: Çapraz gutter, rotasyon ve master için deterministik testler. (Şimdiki durum: kısmi)
  - **Doğrulandı (26.10.2026):** Affine/grup koordinat zinciri, rotasyon/shear, transformed polygon, gutter crossing, synthetic nested groups/master testleri mevcut. Yalnızca sentetik geometri kapanışı; native doğruluk #11 kapsamında açık. Kanıt: [PR #18](https://github.com/Centaurioun/FolioWeave/pull/18).
- [ ] **#11 · P0 · S D:#2,#10 A** — IDML koordinatlarını gerçek InDesign geometrisiyle karşılaştır  
  - Kapanış kanıtı: Birim/eksen dönüştürme ve sapma raporu mevcut. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#12 · P0 · S D:#11 A** — 3–5 gerçek IDML/PDF sayı çiftiyle özel golden corpus  
  - Kapanış kanıtı: Farklı dönemlerden izinli, özel dizinde tutulan referans set. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#13 · P1 · P D:#11** — Yanlış sayfa eşlemesi ve master override uyuşmazlıkları  
  - Kapanış kanıtı: Belirsiz bağlar yanlış kesinlik göstermeden raporlanıyor. (Şimdiki durum: kısmi)
- [ ] **#14 · P1 · P D:#11,#12 A** — Kaynak ve çıktı sayfa görsel fark katmanı  
  - Kapanış kanıtı: Görsel farklar yapısal/natif kanıttan ayrılmış. (Şimdiki durum: yapılmadı/kanıtlanmadı)

### C. Design DNA ve arketipler (8 görev)
> Kaynak kanıtıyla eski sayılardan tasarım dilinin çıkarılması

- [ ] **#15 · P1 · P D:#12** — Eski sayılardan tipografi, grid, beyaz alan ve görsel oran özellikleri  
  - Kapanış kanıtı: Her özellik sayı/sayfa/nesne kimliğine bağlı. (Şimdiki durum: kısmi)
- [ ] **#16 · P1 · S D:#15** — Tekrarlanan desenlerden kaynaklı Layout Archetype kütüphanesi  
  - Kapanış kanıtı: Tekrarlanan adaylar kaynak örneğiyle gruplanmış. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#17 · P1 · P D:#15** — Tasarım dönemlerini ve stil evrimini ayrı modelle  
  - Kapanış kanıtı: Farklı dönemler tek ortalamada eritilmiyor. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#18 · P1 · P D:#15** — Her tasarım önerisine tam provenance bağla  
  - Kapanış kanıtı: Sayı/sayfa/Story/frame bağlantısı açılabiliyor. (Şimdiki durum: kısmi)
- [ ] **#19 · P1 · S D:#16,#18** — Tasarımcının kural ve arketip onay/red/düzeltme arayüzü  
  - Kapanış kanıtı: Onay, red ve gerekçe kalıcı ve izlenebilir. (Şimdiki durum: kısmi)
- [ ] **#20 · P2 · P D:#12,#15** — Tasarım özelliklerini PDF referans görselleriyle doğrula  
  - Kapanış kanıtı: Görsel ve yapısal kaynak yan yana doğrulanıyor. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#21 · P2 · S D:#16,#19,#20 A** — Doğrulanan 3–5 sayı modelini ~50 sayıya ölçekle  
  - Kapanış kanıtı: Partili alma ve örneklem/kapsam raporu var. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#22 · P1 · P D:#16,#18** — Makaleye açıklanabilir, kaynaklı arketip puanlaması  
  - Kapanış kanıtı: No-match ve güven belirsizliği doğru gösteriliyor. (Şimdiki durum: kısmi)

### D. DOCX ve medya sadakati (8 görev)
> Karmaşık Word biçimleri, tablolar, dipnotlar ve görsel yerleştirme

- [ ] **#23 · P1 · P** — Kısmi bold/italik/underline Word run biçimlendirmesi  
  - Kapanış kanıtı: Karakter aralıkları ve stiller kayıpsız round-trip. (Şimdiki durum: kısmi)
  - **Hazırlık kanıtı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39): run-fidelity.ts: exact UTF-16/code-point range and source coverage mapping; no native round-trip. Durum kısmi; gerçek InDesign yerleştirme ve round-trip henüz ölçülmedi.
- [ ] **#24 · P1 · P** — DOCX tablo hücre/satır yapısının yerleştirilmesi  
  - Kapanış kanıtı: Hücre sırası ve metni native çıktıda doğrulanmış. (Şimdiki durum: kısmi)
  - **Hazırlık kanıtı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39): table-preparation.ts: nested table and merge preparation with deterministic order checks; no native placement. Durum kısmi; gerçek InDesign yerleştirme ve round-trip henüz ölçülmedi.
- [ ] **#25 · P1 · P** — Dipnot/sonnotları bağlantılarıyla yerleştir  
  - Kapanış kanıtı: Gövde-dipnot bağları ve metin kaybı denetlenmiş. (Şimdiki durum: kısmi)
  - **Hazırlık kanıtı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39): note-preparation.ts: footnote/endnote resolution and ambiguous/orphan reporting; no native placement. Durum kısmi; gerçek InDesign yerleştirme ve round-trip henüz ölçülmedi.
- [ ] **#26 · P2 · P** — Köprü, referans ve karmaşık karakter stilleri  
  - Kapanış kanıtı: Desteklenen alt küme izlenebilir, kalanlar açık red. (Şimdiki durum: kısmi)
  - **Hazırlık kanıtı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39): reference-preparation.ts: restricted hyperlink and field-reference mapping; no native round-trip. Durum kısmi; gerçek InDesign yerleştirme ve round-trip henüz ölçülmedi.
- [x] **#27 · P1 · P** — Tracked Changes için açık kabul/red politikası  
  - Kapanış kanıtı: Revizyonlar sessizce ana metne karışmıyor. (Şimdiki durum: kısmi)
  - **Doğrulandı (26.10.2026):** DOCX ledger accepted-view politikası: eklemeler accepted text'te ve revizyon kaydında; silmeler sadece revizyon kanıtında. Karmaşık içerik Composer'da review-required. Kanıt: [PR #20](https://github.com/Centaurioun/FolioWeave/pull/20).
- [ ] **#28 · P1 · P** — Görsel, caption, hak ve provenance varlık kütüphanesi  
  - Kapanış kanıtı: İzin, boyut, caption ve içerik ilişkileri izleniyor. (Şimdiki durum: kısmi)
  - **Hazırlık kanıtı:** [PR #39](https://github.com/Centaurioun/FolioWeave/pull/39): media-preparation.ts: embedded media references, SHA-256, caption candidates and rights evidence; no native image placement. Durum kısmi; gerçek InDesign yerleştirme ve round-trip henüz ölçülmedi.
- [ ] **#29 · P2 · S D:#6,#28 A** — Görsel kırpma, yerleşim ve çerçeve oranı politikası  
  - Kapanış kanıtı: Yerleşim, efekt DPI ve izinli kırpma sonucu kanıtlı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#30 · P1 · S D:#2,#23 A** — DOCX kaynak ledger ile native Story metin/stil karşılaştırması  
  - Kapanış kanıtı: Unicode, sıra, stil, kayıp ve destek dışı içerik raporu. (Şimdiki durum: kısmi)

### E. Akıllı sayı planlama (8 görev)
> Sayfa bütçesi, akış, taşma yönetimi ve alternatifler

- [ ] **#31 · P1 · P** — Makale türü, başlık, spot, görsel ve rol sınıflandırması  
  - Kapanış kanıtı: Kapsama oranı, belirsizlik ve kaynak blok kanıtı. (Şimdiki durum: kısmi)
- [ ] **#32 · P1 · S D:#16,#22,#31** — ~20 makalelik Design DNA destekli bütünsel sayı planı  
  - Kapanış kanıtı: Arketip ve sıra önerileri açıklanabilir, tasarımcı onaylı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#33 · P1 · S D:#31,#39 A** — Gerçek sığma ölçümüyle sayfa ihtiyacı hesaplama  
  - Kapanış kanıtı: Sayfa aralığı varsayım değil gerçek native ölçümle ayrılmış. (Şimdiki durum: kısmi)
- [ ] **#34 · P1 · S D:#32,#33** — Bütçe, kilitli bölüm ve başlangıç sayfası optimizasyonu  
  - Kapanış kanıtı: Sert kısıtları çiğnemeyen sürümlü plan üretiliyor. (Şimdiki durum: kısmi)
- [ ] **#35 · P1 · S D:#6,#30 A** — Story metnini çoklu çerçeve/sayfaya akıtma  
  - Kapanış kanıtı: Gerçek native thread akışı ve metin bütünlüğü doğrulanmış. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#36 · P1 · S D:#35,#39 A** — Taşma için devam sayfası veya arketip değişimi  
  - Kapanış kanıtı: Belirli bütçede sınırlı retry, aksi halde insan kararı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#37 · P2 · P D:#32,#36** — Alternatif mizanpajları yan yana karşılaştır  
  - Kapanış kanıtı: Alternatifler ve seçim gerekçesi görülebiliyor. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#38 · P1 · S D:#34,#35,#36 A** — Tam sayıda tutarlı sayfa ritmi ve yayın kompozisyonu  
  - Kapanış kanıtı: Dergi çapında sayfa sırası ve akış tasarımcıca onaylı. (Şimdiki durum: yapılmadı/kanıtlanmadı)

### F. Native preflight ve prova (7 görev)
> Font, overset, DPI, CMYK, PDF preset ve kanıt durumları

- [ ] **#39 · P0 · S D:#1,#2 A** — Gerçek InDesign overset ölçümü  
  - Kapanış kanıtı: Hedef Story bazında native taşma bilgisi ölçülmüş. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#40 · P1 · P D:#2 A** — Eksik font/ikame ve karakter stili denetimi  
  - Kapanış kanıtı: Gerçek host font listesi ve hata raporu. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#41 · P1 · P D:#2 A** — Kopuk görsel linki, efektif DPI, renk profili  
  - Kapanış kanıtı: Pas geçilen kural PASS olarak gösterilmiyor. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#42 · P1 · S D:#8,#40,#41 A** — PDF preset ve baskı öncesi profil doğrulama  
  - Kapanış kanıtı: PDF preset, kaynak ve kural kapsamı kayıtlı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#43 · P1 · P** — Preflight sonuç şeması ve kapsamlı durum sınıflaması  
  - Kapanış kanıtı: Pass/finding/skipped/disabled/not-measured/error ayrımı. (Şimdiki durum: kısmi)
- [ ] **#44 · P1 · P D:#8,#14 A** — Gerçek çıktı ile kaynak arasındaki görsel/yapısal fark kontrolü  
  - Kapanış kanıtı: Kapsam, görsel fark ve içerik kanıtı ayrı raporlu. (Şimdiki durum: kısmi)
- [ ] **#45 · P1 · S D:#42,#43,#44 A** — Native-proof attestation ve baskıya hazır terfi politikası  
  - Kapanış kanıtı: Kapsam dışı kontrollerde yanlış yeşil yok; insan onayı var. (Şimdiki durum: kısmi)

### G. Editoryal UX ve E2E (6 görev)
> Karşılaştırma, kontrol ekranları, erişilebilirlik ve iş akışı

- [ ] **#46 · P1 · P D:#14** — Kaynak sayfa / yeni mizanpaj yan yana görünümü  
  - Kapanış kanıtı: Kaynak PDF / yaklaşık / native proof etiketleri ayrı. (Şimdiki durum: kısmi)
- [ ] **#47 · P1 · P D:#13** — Story/frame/hata görsel bindirmeleri (overlay)  
  - Kapanış kanıtı: Hatalı nesne kaynak kimliğiyle seçilebiliyor. (Şimdiki durum: kısmi)
- [ ] **#48 · P1 · P D:#19** — Design DNA arketip galeri ve kabul-red ekranı  
  - Kapanış kanıtı: Kanıt, örnek sayfa ve gerekçeli review arayüzü. (Şimdiki durum: kısmi)
- [ ] **#49 · P1 · P D:#45** — Native QC ve export ekranlarını uçtan uca bağla  
  - Kapanış kanıtı: Kaynak→işlem→kanıt→indirme zinciri görülebiliyor. (Şimdiki durum: kısmi)
- [ ] **#50 · P2 · P** — İlerleme, güvenli iptal, tekrar ve recovery kullanıcı ekranları  
  - Kapanış kanıtı: Belirsiz durum başarı gibi raporlanmıyor. (Şimdiki durum: kısmi)
- [ ] **#51 · P2 · P** — Tam gerçek file-picker E2E, erişilebilirlik, responsive QA  
  - Kapanış kanıtı: 375/768/1024/1440 ve import→download akışı testli. (Şimdiki durum: kısmi)

### H. AI ve MCP (6 görev)
> Güvenli servis paylaşımı, öneriler ve isteğe bağlı uzak erişim

- [ ] **#52 · P2 · P D:#22 C** — Gemini önerilerini gerçek kaynakta ölç ve sınırlandır  
  - Kapanış kanıtı: Opt-in, düşük veri paylaşımı ve ölçülmüş doğruluk. (Şimdiki durum: kısmi)
- [ ] **#53 · P2 · P D:#52,#19 C** — AI arketip puanlarını tasarımcı kararıyla kıyasla  
  - Kapanış kanıtı: Model vs deterministik baseline karşılaştırması. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#54 · P2 · P** — MCP sunucusuyla mevcut servisleri araç olarak sun  
  - Kapanış kanıtı: Resmi SDK, şemalı araçlar ve doğrulanmış local istemci. (Şimdiki durum: kısmi — PR #37 STDIO read-only SDK testi var; PR henüz merge edilmedi)
- [ ] **#55 · P2 · S D:#54** — Codex/Claude/Antigravity ile yerel MCP iş akışı  
  - Kapanış kanıtı: İstemci proje inceler, plan önerir, onay ister. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#56 · P2 · S D:#54** — MCP capability allowlist ve onaylı export kapıları  
  - Kapanış kanıtı: Bilinmeyen veya izinsiz komut yürütülmüyor. (Şimdiki durum: kısmi)
- [ ] **#57 · P3 · S D:#54,#56 A C** — Kimlik doğrulanmış uzak MCP erişimi  
  - Kapanış kanıtı: Gereksinim ve tehdit modeli onaylıysa açılır. (Şimdiki durum: yapılmadı/kanıtlanmadı)

### I. Sağlamlık, gizlilik ve teknik borç (6 görev)
> Fault injection, depolama, gizlilik ve dokümantasyon

- [x] **#58 · P1 · P** — Kalan cross-store fault injection matrisi  
  - Kapanış kanıtı: Her yazma sınırı için restart/replay/corruption negatif testi. (Şimdiki durum: kısmi)
  - **Doğrulandı (26.10.2026):** Mevcut Composer için 14 gerçek store restart/fault boundary testi; duplicate/replay, corruption ve kaynak değişmezliği. Native yazma kilidi ayrı #59 görevidir. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19).
- [ ] **#59 · P1 · S D:#6,#58 A** — Native eşzamanlılık kilidi ve unknown outcome kurtarma  
  - Kapanış kanıtı: Aynı Adobe hostunda eşzamanlı yazım reddediliyor. (Şimdiki durum: kısmi)
- [ ] **#60 · P1 · P** — Yerel özel dosyaların yedekleme, erişim, şifreleme politikası  
  - Kapanış kanıtı: Geri yükleme, bütünlük ve dosya izinleri sınanmış. (Şimdiki durum: kısmi)
- [ ] **#61 · P2 · P A C** — Harici AI veri işleme/onay ve retention politikası  
  - Kapanış kanıtı: Servis kullanılacaksa ayrı belgeli kullanıcı izni var. (Şimdiki durum: kısmi)
- [x] **#62 · P2 · P** — Vite uyarıları, chunk boyutu ve bakım iyileştirmeleri  
  - Kapanış kanıtı: Mevcut uyarılar belgelenmiş ve güvenli düzeltme ölçülmüş. (Şimdiki durum: kısmi)
  - **Doğrulandı (26.10.2026):** PR #19 Vite ESM __dirname uyarısını düzeltti; PR #24 chunk'ı 521.02 kB→255.72 kB ölçerek küçülttü ve E2E doğruladı. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19), [PR #24](https://github.com/Centaurioun/FolioWeave/pull/24).
- [x] **#63 · P2 · P** — README, tasarım ve ürün dokümanlarını PR #15’e eşitle  
  - Kapanış kanıtı: Yapısal IDML üretimiyle eski “metin yazılmaz” beyanı uyumlu. (Şimdiki durum: yapılmadı/kanıtlanmadı)
  - **Doğrulandı (26.10.2026):** README ve Composer tasarım belgeleri PR #15'teki çoklu makale/IDML türevi, yapısal QC, native sınırlarıyla uyumlu hale getirildi. Kanıt: [PR #19](https://github.com/Centaurioun/FolioWeave/pull/19).

### J. Geri bildirim ve ölçüm (5 görev)
> Tasarımcı düzeltmeleri ve gerçek zaman kazancı ölçümü

- [ ] **#64 · P2 · S D:#6,#45** — Tasarımcı düzeltmelerini onaylı, kaynaklı kaydet  
  - Kapanış kanıtı: Düzeltmeler izinli, geri alınabilir ve kaynak bağlı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#65 · P2 · S D:#16,#64** — Düzeltmelerden arketip öneri sıralamasını iyileştir  
  - Kapanış kanıtı: Veri kaynağı ölçülmüş, yanlış otomatik öğrenme yok. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#66 · P2 · S D:#8,#38 A** — FolioWeave vs manuel tasarım benchmark’ı  
  - Kapanış kanıtı: Aynı iş türünde kör/karşılaştırmalı deney kayıtlı. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#67 · P2 · S D:#66** — Zaman, kabul, overset ve hata KPI ölçümü  
  - Kapanış kanıtı: Önce/sonra zaman ve kabul oranı örneklemle raporlu. (Şimdiki durum: yapılmadı/kanıtlanmadı)
- [ ] **#68 · P2 · P D:#16,#66** — Farklı sayı ve dönemlerde bağımsız öneri validasyonu  
  - Kapanış kanıtı: Held-out örneklem ve tasarımcı kararlarıyla doğrulama. (Şimdiki durum: yapılmadı/kanıtlanmadı)

## 8-cycle iterative refinement (yöntem kaydı)

1. **Brainstorming / ürün sonucu:** Amaç 68 checkbox’ı kapatmak değil, tasarımcı tarafından onaylanmış güvenilir bir dergi sayısı üretmek. Çıktı kanıt sınıfları ayrıldı.
2. **Kanıt ve mevcut durum ayrıştırması:** PR #15 dahil tamamlanan temeller tekrar açılmadı. Kısmi uygulanmış işler [ ] kaldı; doğrulanmış tamamlanma iddiası üretilmedi.
3. **İş kırılımı ve kimlikler:** Önceki cevaptaki A–J ve #1–#68 kimlikleri korundu. Her işe tek sorumluluk, kısa kabul ölçütü ve P0–P3 öncelik eklendi.
4. **Dependency DAG ve kritik yol:** Ön koşul kimlikleri tek tek işlendi; döngüsüz graph doğrulandı. Native okuma→geometry golden→backend kararı→native yazma→proof ana yolu ayrıldı.
5. **Paralellik ve kaynak sahipliği:** P kod/araştırma hattı için uygun; S sıralı iş. D tamamlandıktan sonra P mümkün. Aynı InDesign hostundaki gerçek pilot/işlemler daima seri.
6. **Adversarial güvenlik ve insan yetkisi:** Özel arşiv, gerçek Adobe çalıştırma, native yazma/export ve uzak servisler A iznine tabi. Orijinal kaynak değişmez, native proof taklidi yapılmaz.
7. **Test, kabul ve kapsam sınırları:** Her görev için kapanış kanıtı tanımı var. Kısmi DOCX desteği ve InDesign NOT TESTED ayrı tutuldu. Koşullu C’ler otomatik roadmap zorunluluğu değil.
8. **Kullanılabilirlik ve dayanıklı teslim:** Aranabilir/açılır ağaç, marker filtresi, bağımlılık görünümü, kanıt notu, yerel ilerleme, Markdown/JSON dışa aktarma ve geri yükleme tasarlandı.

## Uygulama ilkeleri

- **P ≠ izinsiz yürütme.** P, bağımsız kod/analiz işlerinin hazır olduğunda eşzamanlı yürütülebilmesidir; aynı Adobe InDesign oturumundaki gerçek işlemler ve native pilotlar tek operatör tarafından sırayla yürütülür.
- **D ve P birlikte olabilir.** Bağımlılıklar çözülene kadar beklenir; ardından bağımsız diğer işlerle paralel yürütülebilir.
- **A ayrı bir kullanıcı kararıdır.** Check box işaretlemek gerçek dosyalara erişim veya Adobe komut çalıştırma izni vermez.
- **C koşulludur.** Hedef doğrulanmadan gereksiz sistem kurulmaz.
- **Provenance:** kaynak IDML/DOCX değişmez; belgeler ve lisanslı fontlar özel yerel depoda, Git dışında kalır.
- **Kanıt sınıfları:** sentetik yapısal QC ≠ gerçek native doğrulama ≠ baskıya hazır prova.

## Altı birleşik ürün kilometre taşı

- **M1 — Native doğruluk** — Gerçek Adobe koşulu; salt okunur veri ve ilk IDML round-trip. İşler: #1, #2, #3, #10, #11, #12, #39
- **M2 — Güvenilir native üretim** — Backend seçimi, güvenli yazım ve kanıt zinciri. İşler: #4, #5, #6, #7, #8, #9, #30, #40, #41, #42, #43, #45, #58, #59
- **M3 — Editoryal içerik ve sayfa akışı** — Gelişmiş DOCX sadakati, sayfa bütçesi, taşma. İşler: #23, #24, #25, #27, #28, #31, #33, #34, #35, #36, #38
- **M4 — Kanıtlı Design DNA** — Gerçek tarihsel sayılar ve insan incelemesi. İşler: #13, #15, #16, #17, #18, #19, #20, #21, #22, #32
- **M5 — UX ve entegrasyon** — Üretim ekranları, görsel karşılaştırma, bakım. İşler: #14, #29, #37, #44, #46, #47, #48, #49, #50, #51, #60, #62, #63
- **M6 — Gelecek ekosistem** — MCP, AI, benchmark, öğrenme ve koşullu uzak erişim. İşler: #26, #52, #53, #54, #55, #56, #57, #61, #64, #65, #66, #67, #68

Kaynak kodu: https://github.com/Centaurioun/FolioWeave/tree/main
Teknik G0–G6 planı: https://github.com/Centaurioun/FolioWeave/blob/main/docs/superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md