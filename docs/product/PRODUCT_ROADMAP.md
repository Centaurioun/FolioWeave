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
