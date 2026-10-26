# FolioWeave — tek gelişim ağacı

Bu klasör, 25 Ekim 2026'da hazırlanmış aynı **A–J, #01–#68** numaralı, sekiz çevrimli değerlendirmeden geçmiş geliştirme ağacını saklar. İkinci veya bağımsız bir yol haritası değildir.

- [Checkbox'lı Markdown (26 Ekim kanıt güncellemesi)](FolioWeave_Roadmap_2026-10-26.md)
- [Etkileşimli HTML](FolioWeave_Roadmap_Interactive_2026-10-26.html) — yerel ilerleme, filtreleme, bağımlılıklar, veri dışa aktarma; GitHub dosya görüntüleyicisi bunu uygulama olarak çalıştırmaz, yerel tarayıcıda açın
- [Tam JSON veri modeli](FolioWeave_Roadmap_2026-10-26.json) — A–J #01–#68, kullanıcı checkbox'larından bağımsız kanıtlı MCP alt listesi

**26 Ekim kanıt denetimi (PR #38 merge sonrası):** A (#17), B (#18), D (#20), I (#19) paralel PR'ları merge edilmiştir. Ana görev listesinde #02, #10, #27, #58, #62, #63 kapanmıştır (**6/68**); #02 yalnızca sentetik native fixture kapsamındadır. A'nın sentetik metadata kabulü tamam; gerçek dergi/IDML genel uyumluluğu ve native yerleştirme açık; PR teslimi ≠ 68 ana görev kabulü. [Ayrıntılar](FolioWeave_Roadmap_2026-10-26.md).

**İşaretleme kuralı:** [x] yalnızca kapanış kabul ölçütü doğrulandığında; [ ] kısmi, bekleyen veya sahada sonuç vermeyen görev. P=paralel uygun, S=seri, D:#=bağımlılık, A=ayrı gerçek host/özel veri yetkisi, C=koşullu. MCP-01–MCP-09 alt adımları ana 68 görevi kapatmaz.

**Şu andaki temel kanıt:** [PR #33](https://github.com/Centaurioun/FolioWeave/pull/33) pinli Nutria 197 katalog, gerçek `document_listOpen` başarı, `font_list` canlı hata ve yetki kontrolleri; 2 allowlisted / 193 pending / 2 refused. Yetkili native belge mutasyonu kanıtlanmamıştır.

**Açık engeller:** `font_list` hata tanısı, kalan 193 pending araç için source-level semantik inceleme, her araç ailesinin typed native hedef/onay politikası, sadece ayrı yetkilendirilmiş sentetik test belgelerinde yazma/export pilotu ve 22 npm audit bulgusunun risk değerlendirmesi. Etiket ve PR başarıları gerçek belge kanıtı yerine geçmez.

**Son durum:** [PR #38](https://github.com/Centaurioun/FolioWeave/pull/38) merge ile panelsiz iki gerçek sentetik INDD metadata koşusu ve #02 kabulü eklendi. [PR #33](https://github.com/Centaurioun/FolioWeave/pull/33) hâlâ açık/Draft; yol haritası dosyaları o dalda tutuluyor. #01, #03–#09 ve sonraki gerçek yayın işleri açık. #34–#37 ve #39 kapsamları PR kapanmadan kısmi sayılır.
