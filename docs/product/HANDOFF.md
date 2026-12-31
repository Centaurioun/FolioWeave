> **Güncel başlangıç** — [Teamwork P26–P40 üretim ve kabul planı](TEAMWORK.md). Aşağıdaki eski sürüm, eşleştirme ve bekleme notları tarihsel kayıttır.

# FolioWeave • P26–P28 yerel ara sürüm

**Devam edildi • P26.1.** Pilot tekrar başlatıldı. Önceki tarayıcı oturumları geçersiz. Proje ve gönderim durumunu yeniden doğrula. En son denetim için bu belgenin sonuna bak.

**Geçmiş duraklama kaydı • 31 Aralık 2026.** Devam talimatı geldiğinde bu çalışma ağacında Git durumunu kontrol et. Son yerel dilim P38. 1815 test ve lint geçti. Önceki iki proje önerisinin durumu expired. Örnek dışında pilot proje yoktu. Yerel sunucu eşleştirmeyi korumak için açık bırakıldı. Güncel durumu yeniden ölç. Kullanıcı hazır olmadan süreli öneri gönderme. Gerçek işlem için eşleştirilmiş editörün açık kararı gerekli. P26.1 için sıradaki adım proje, ardından ayrı içe aktarma önerisi ve yalnızca izinli türevde Adobe bağlantı doğrulaması. Özel pilot dizinindeki PAUSE-20261231.md çalışma ayrıntılarını içerir. Gönderim veya main ile birleştirme yapılmadı.

Ürün tabanı [PR 392](https://github.com/Centaurioun/FolioWeave/pull/392) ile birleşen `acb4b720d03764df12850b0abe64a6c528ca4731`. Bu bir başlangıç kaydıdır. Önce AGENTS.md ve canlı Git durumunu kontrol et. Ana çalışma kopyasını, kullanıcı değişikliklerini ve başka dalları koru. Eski çalışmaların yetkileri devralınmaz.

**Önce çalışma ağacını koru.** İlk yerel dilim 735673b6. Sonraki dilimde Word yan parçaları ayrıştırıldı. İzole pilotun MCP ve editör süreçleri aynı veri dizinine bağlı. Bekleyen işlemi yeni anahtarla yineleme. V01 ve V03–V08 için [yerel kanıtı](ACCEPTANCE_CRITERIA.md) ve [çalıştırma notunu](MCP_AND_CLI.md) kullan. P29–P31 hazırlığı yol haritasında. P26–P28 kapanmadı.

**Sıradaki iş P26.1 canlı kabul.** Eşlenmiş ve yeni sürüme bağlı izole pilotta onaylı türev için eski şablon bağlantılarının kimlik, kaynak ve hak eşlemesini tamamla. Mevcut yerel ZIP çıkarma yolu InDesign dosyasının bağlantılarını kendiliğinden değiştirmez. Kullanıcı onayı olmadan otomatik yeniden bağlama yapma.

**İlk devir hedefi.** Mevcut yerel pilotun özel betiklere bağımlılığını kaldır. İlk dilim, yerel teslimin açılışında kayıp, eski ve paket dışı bağlantıların gerçek InDesign üzerinden ayrıştırılması. Sadece dosya özeti ve bağlantı durumu yeterli olmadı. Aynı içerik farklı tarihle eski göründü. Sağlam görünen bağlantılar eski klasöre gidebildi.

1. Makineye özel devir notundaki kanıtları oku. Gerçek veriyi Git dışında tut. Eski betikleri doğrudan çalıştırma.
2. [Mevcut durum](CURRENT_STATE.md), [engeller](KNOWN_LIMITATIONS.md) ve [P26–P28](PRODUCT_ROADMAP.md) bölümlerini kullan. Önce sentetik bir tekrar üretim testi oluştur.
3. Onaylı yerel işlemi ortak çekirdeğe bağla. Eksik bir kanıtı başarı sayma. Aynı mesajla yinelenen yan etkileri engelle.
4. Kapsamı [kabul ölçütleri](ACCEPTANCE_CRITERIA.md) ile kaydet. Her dilimde doğrulanan sürümü, kalan riski ve sonraki tek adımı güncelle.

Gerektiğinde [amaç](PRODUCT_VISION.md), [mimari](ARCHITECTURE_DECISIONS.md), [MCP ve CLI](MCP_AND_CLI.md), [Gemini](GEMINI_WORKFLOW.md) belgelerine dön. Eski kampanyaların tamamını baştan okuma.


### P29–P31 • profil ve seçim

P26–P28 açık. P29–P31 için e74d176f üzerine ilk korumalar eklendi. Sıradaki bağımsız iş P32 bölüm sırası ve sayfa maliyetleri.


### P32–P35 ve P37 • ölçüm

Sıradaki açık P36 kusuru, proje talebi beklerken next_issue_step aracının yeni proje önermesi.


### P36, P38–P40 • yerel deneme

İzole pilotta yeni talep göndermeden önce mevcut proje talebini doğrula. Yalnızca applied durumunda içe aktarma talebi üret. Uygulama sunucusunu kullanıcı eşleştirmesi sırasında yeniden başlatma.


### P26.1 ve V06 — bağlantı karşılaştırması

MCP inspect_inbox_links ve CLI inbox links için preview_inbox çıktısındaki IDML reference ve snapshot kullanılır. measure=true ile her sayfada en çok 12 çerçevenin benzersiz adayları okunur. Önceki güvenilir ölçümden frameRef, sha256 ve mtimeNs üçlülerini aynı sayfanın baseline dizisine ver. Eski proje isteği zaman aşımına uğradı. Eşleşme tek başına proje onayı sağlamaz.


### P36 ve P40 — boş pilotta onay erişimi

Eşleştirilmiş tarayıcıda /#oneriler yalnızca kartları okur. Eşleştirme bitince bu bağlantıya ulaşılabilir. Eski talep zaman aşımına uğrayınca örnek dışında proje olmadığı doğrulandı ve yeni talep gönderildi. Durumu get_proposal_status ile doğrula.


### P27 ve V01 — açıklama etiketleri

Yer imi ve nesne açıklamalarını yalnız sıfır kaynak karakteri ve bağımsız nesne kanıtı varsa tanı. Son hizalama farkı için alternate_content ve konumunu denetle. Onay engellerini koru.


### P27 ve P36 — Word klasörü

MCP review_inbox_manuscripts veya CLI inbox manuscripts ile preview_inbox snapshot değerini ve nextOffset kullan. Her sayfada 8 kaynak döner. Ayrıntılar inspect_inbox_manuscript içinde. İlk engel sonraki engelleri dışlamaz.


### P28 — geçmiş teslimin kurtarılması

Yerel issue restore-reference - komutu ve girdileri docs/workflows/controlled-issue-production.md içinde. Yalnız güvenilir bağımsız klasör ve arşiv özetiyle çalışır. Yeni paketler için issue restore - geçerli.


### P26.2 ve P37 — prova fontları

review_native_proof ilk sonuç sayfasında doğrulanmış PDF baytlarından pdffonts ölçümü sunar. Eksik araç veya okunamayan çıktı unavailable döner. Font adları ve dosya yolları dışarı çıkmaz.


### P38 ve V12 — 31 Aralık 2026 duraklama kaydı

Aynı konumdaki Word revizyonlarında biçim özellikleri, diğer parçalar ve metin aralığı sınırları korunuyor. Belirsiz durumlar duruyor. Kaynak ve inceleme kararlarını koru.


### P26.1 — türev kapatıldıktan sonra bağlantı denetimi

Yeniden başlatılan pilot başlangıçta fab7177c üzerinden derlendi. Güncel değişiklikleri canlı çalıştırmadan önce sunucu sürümünü denetle. Önceki eşleştirme sunucu kapanınca kayboldu. Son iki talep expired, yeni proje için kullanıcı hazır olana dek bekle.


### P29–P30 — önceki sayı adayları

MCP review_inbox_references ve CLI inbox references sayı ve dosya referanslarını güncel snapshot ile ölçer. Kalibrasyon ve değerlendirme numaralarını reservedIssues içinde tut. Varsayılan baskıyı dosya adından çıkarma.


### P36 ve P40 — çevrimdışı hazırlık

Pilotun ayrı yetki deposu resmî araçla çevrimdışı kuruldu. Sunucu bef5b6ca ile yeniden açıldı. İstemciyi kaynaktan çalıştır. Yerel eşleştirme ve kullanıcı kararı bekleniyor. Süreli talebi kendiliğinden yineleme.


### P27 — Word önizlemesi ve inceleme nedenleri

MCP review_inbox_manuscripts taramasında 144 kaydın 73’ü önizlenebiliyor. Aktarım onayı verilmedi. Pilot sunucuya yeni kodun yüklenmesi için yeniden başlatma gerekir.


### P28 — birden çok çerçevede aynı bağlantı

c7b3a78a sonrasında paketleme ve geri yükleme her çerçevenin kayıtlı tarihini tek fiziksel dosyayla karşılaştırıyor.
