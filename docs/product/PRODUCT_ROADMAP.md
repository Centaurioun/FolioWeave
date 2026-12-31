> **Güncel başlangıç** — [Teamwork P26–P40 üretim ve kabul planı](TEAMWORK.md). Aşağıdaki eski sürüm, eşleştirme ve bekleme notları tarihsel kayıttır.

# Kalan üretim planı

Bunlar çalışma paketleridir. Her pakette mevcut işlevi önce doğrula, eksik davranışı tamamla ve ilgili V senaryosunu güncelle. Sıra bağımlılıkları gösterir. MCP erişimini her dilimde koru.

| Paket | Kapsam ve çıkış ölçütü |
|---|---|
| P26 | Özel kabul adımlarını ürüne taşı. Gerçek yerel bağlantı kökü, font, taşma, zaman aşımı ve yeniden açma sonuçları bağımsız raporlansın. Aynı işleme gereksiz tekrar olmasın. |
| P27 | Word inceleme nedenlerini gruplandır. Boş dosya, dipnot, tablo, bağlantı, izlenen değişiklikler, stiller, görseller ve boşlukları kaynak bloklarıyla mutabık kıl. Açıklanamayan içerikte dur. |
| P28 | Paket çıkarma ve yeniden bağlamayı iki farklı dizinde dene. Özet ve güvenli tarih koruması, bağlantı kökü, lisans, tekrar açma ve bozuk paket reddini doğrula. |
| P29 | Önceki sayılardan onaylanabilir, sürümlü ve yayın kimliğine bağlı tasarım profili üret. Referans değişirse onayı yenile. |
| P30 | Profilde kanıtlanan şablon ailelerini çıkar. Düzen, stil, başlık, yazar, görsel ve sabit alan rollerini ayır. Önceki içerikten kalanları raporla. |
| P31 | Yazı türü ve şablon adaylarını gerekçeli sırala. Belirsiz sonuç ve çakışan atamalarda editöre dön. |
| P32 | Sayı planında bölüm sırası, sayfa bütçesi, reklam, sabit sayfa, sağ-sol ve alternatif maliyetlerini birlikte denetle. |
| P33 | Bağlı çerçevelerde gerçek yeniden akışı ölç. Şiir, başlık, sütun dengesi ve devam sayfası sınırlarını profilden al. Başarısız düzeltmede türevi geri al. |
| P34 | Onaylı görsel ve çerçeve eşlemesini uygula. Kırpma, oran, efektif PPI, hak, kredi, tekrar ve eksikleri denetle. |
| P35 | Yerel dizgiden içindekiler ve çapraz referansları güncelle. Basılı folyo, yerel etiket ve fiziksel sayfayı ayır. Sayı kapsamını uzlaştır. |
| P36 | Claude ve Codex'te baştan sona üretimi, CLI eşliğini, kısa sayfalı yanıtları, onayı, devamı ve plugin kurulumunu doğrula. |
| P37 | Gerçek işlenmiş provaları incele. Sınırlı düzeltme sonrası tekrar ölç, görsel şüpheleri editöre bırak. |
| P38 | Elle düzenlenen türevde yeni Word sürümünü seçici uygula. Değişmemiş blokları ve rötuşları koru, çift değişiklikleri durdur. |
| P39 | Kesinti, iptal, taşıma, eksik varlık, bozuk yedek ve tekrar denemelerini izole kopyalarda sına. Geri yüklenen içeriği ölç. |
| P40 | Kullanıcı akışını sadeleştir. Stitch alternatiflerini işlev kaybına karşı değerlendir. Kurulum, yükseltme, ikinci Mac ve gerçek editör kabulü ile bitir. |

## İlk uygulama sırası

- P26.1 için tests/production-intake-delivery.test.ts etrafında doğru özetle yanlış kök, aynı baytla eski tarih, eksik dosya ve belirsiz eşleşmeyi ayırt eden testler yaz. Yerel ölçüm ile yapısal envanteri ayrı döndür.
- P26.2 için belge font listesi ile kullanılan metin aralıklarını karşılaştır. Font durumunu kanıtı ile sakla. Onaysız ikame yapma.
- P26.3 için ölçülen taşma, düzen sınırları, yeniden açma ve iptal sonrası uzlaşma adımlarını ortak üretim yoluna bağla. Onaylı yerel kopyada V03–V08'i tekrarla.
- P27 ve P28 ile bilgi kaybı ve taşınabilirlik risklerini kapat. Daha sonra 86–88 profiliyle 89'u üretme deneyine geç.

## P29–P31 hazırlığı

| İş | Mevcut giriş | İlk regresyon |
|---|---|---|
| P29 | `packages/design-dna/src/planning-compat.ts` içinde kısıt özeti ve doğrulama, `eras/barrier.ts` içinde dönem sınırı, `src/server/production/style-consensus.ts` içinde geçmiş seçimleri | Yayın kimliği, kaynak özetleri, dönem veya sürümden biri değiştiğinde eski onayla devam edilememeli. Aynı referans iki bağımsız oy sayılmamalı. |
| P30 | `packages/design-dna/src/archetypes/derivation.ts` ve `src/server/production/linked-frames.ts` | Sentetik çift sayfada sabit alan, eski yazar, bağlı görsel, etkin ve yetim Story ayrılmalı. Açıklanamayan kalıntı yerleştirmeyi durdurmalı. |
| P31 | `packages/issue-planner/src/article-classification.ts`, `packages/design-dna/src/retrieval/filters.ts` ve `engine.ts` | Eşit puan, uygun aday yokluğu ve aynı çerçeveye iki yazı durumunda gerekçeler korunmalı ve atama beklemeli. |

İlk karşılaştırmada 86–88 referanslarını ayrı özet listesiyle dondur. 89 tasarımını, pilot eşlemelerini ve önceden ölçülmüş hedefleri sıralama girdisinden çıkar. Gerçek profil onayı alınmadı.


P27 kapsamında üstbilgi, altbilgi ve yer imi grupları geldi. Sonraki kontrol desteklenmeyen ana gövde blokları. P29 için profilin yayıma ve referans baytlarına bağlılığını dizgi öncesi yeniden denetle.


### P29–P31 • profil ve seçim

P29 referans değişimi denetimi, P30 rol ve kalıntı özeti, P31 eşitlik ve çakışma denetimi uygulandı. Gerçek geçmiş sayı dönüşümü ve editörle aile incelemesi açık.


### P32–P35 ve P37 • ölçüm

P32 plan maliyetleri, P33 geri alınan özellik doğrulaması, P34 bağlantı ve çözünürlük uyarıları, P35 makale aralıkları, P37 prova uyarıları için ilk ekler.


### P36, P38–P40 • yerel deneme

P36 yeniden başlama, P38 sabit komşulu kıta boşlukları, P39 eski yedekleri tarama ve P40 Türkçe eşleştirme akışı eklendi. Gerçek ikinci cihaz, yayın ve kullanıcı kabulü açık.


### P26.1 ve V06 — bağlantı karşılaştırması

Yapısal bağlantı taraması ile aday ölçümü hazır. Sonraki adım onaylı türevde gerçek Adobe bağlantı kökü ve yeniden açılma kontrolü.


### P36 ve P40 — boş pilotta onay erişimi

Sıradaki canlı adım proje onayından sonra dört kopyanın güncel kimlikleriyle içe aktarma teklifi.


### P27 ve V01 — açıklama etiketleri

Sırada şablon önizlemesi durdurulan 19 kaynak için engel nedenlerinin incelenmesi var.


### P27 ve P36 — Word klasörü

Şablon önizlemesinde engel nedenlerini sınıflandır. Karmaşık yazı biçimleri veya semantik yer imlerini sessizce kaldırma.


### P28 — geçmiş teslimin kurtarılması

Yeni dizinde Adobe açılışı ve bağlantı kökü kanıtı hâlâ gerekli. Eski teslim için yeni yayın onayı üretme.


### P26.2 ve P37 — prova fontları

İlk sayfadaki kaynak sayımıyla yerel metin aralığı kanıtlarını ayrı değerlendir. Canlı uygulama ölçümü ve glif incelemesi açık.


### P38 ve V12 — 31 Aralık 2026 duraklama kaydı

P26.1 canlı kabul öncelikli. P38 için gerçek editör revizyonunu ve rötuşlu IDML kopyasını ayrı onaylı belge çifti ile doğrula. P26–P40 ve V01–V16 genel hedefi açık.


### P26.1 — türev kapatıldıktan sonra bağlantı denetimi

Eski şablondan gelen PDF, AI ve PSD için yetkili kaynak eşleştirmesi hâlâ açık. V06 canlı kabulde türev kimliği, klasör ve bağlantı durumunu birlikte ölç.


### P29–P30 — önceki sayı adayları

Yetkili iç sayı seçimi ve izinli IDML dışa aktarımı ardından inspect_design_recurrence. 88 için sürüm belirsiz. Otomatik seçilmedi.


### P36 ve P40 — çevrimdışı hazırlık

İlk eşleştirme, proje ve içe aktarma sonrasında gerçek pilotta izinli açılışı ölç. Yetki deposunu tekrar kurma.


### P27 — Word önizlemesi ve inceleme nedenleri

Bölüm düzenini ve metin yönünü koruyan aktarımı doğrulamadan bu engelleri kaldırma. İlk engel giderilince başka neden çıkabilir.


### P28 — birden çok çerçevede aynı bağlantı

Onaylı JPG ve PNG bağlantıları için paylaşılan görsel testi geçti. PDF, AI ve PSD kapsamı ayrı kalıyor.
