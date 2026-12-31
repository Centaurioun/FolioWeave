> **Güncel başlangıç** — [Teamwork P26–P40 üretim ve kabul planı](TEAMWORK.md). Aşağıdaki eski sürüm, eşleştirme ve bekleme notları tarihsel kayıttır.

# Doğrulanmış başlangıç

P0–P25 geliştirme ve refactoring döneminin ardından kabul çalışmaları başladı. Önceki sürümde 1.785 birim ve sözleşme testi, 35 tarayıcı testi, tip denetimi ve üretim derlemesi geçti. [CI](https://github.com/Centaurioun/FolioWeave/actions/runs/52798064280) ve [CodeScene](https://codescene.io/projects/89876/delta/results/9128083) sonuçları bu sürüme aittir.

Mevcut bir sayının kopyasında üç şiir, altı aktif Story ve 183 paragraf üzerinde yerel pilot gerçekleştirildi. Word metinleri ve yeniden açılan türev eşleşti. Dört taşma özel müdahalelerle giderildi. 105 bağlantı ve 84 ayrı dosya değerlendirildi. Gerçek yerel PDF alındı. Kalan sayfalar kaynak tasarımdan geldi. Bu çalışma tam sayı üretimi veya standart MCP akışının kabulü değildir.

Özel kabul dosyaları ve makine yolları depo dışında saklanır. Mevcut kaynakta P16–P25 işlevlerini bulmak için src/server/mcp/production-guide.ts ve tests/production-intake-delivery.test.ts ile başla. Açık alternatif PR'ları paketlerin devamı sayma. Kesişen kapsamı ve ataları yeniden incele.

## P26 ara kontrolü • 65632c10 üzerindeki yerel değişiklikler

Yeniden açılan INDD için dış bağlantıların kök sayımları ve eksik fontların kullanım aralığı sayımları eklendi. Font çelişkisi engel olmaya devam eder. V03–V07 için sentetik yayın, taşma ve kurtarma dahil 58 test geçti. Canlı çalıştırma ve eşlenmiş editör onayı yok. Sıradaki yerel adım, izinli türevde bağlantı ve font ölçümünü tekrar almak.

## P27 kaynak denetimi

65632c10 üzerindeki değişikliklerle 28 hedefli test geçti. 144 yerel özet doğrulandı. 1 boş belge, 56 kapsam incelemesi ve 42 hizalama bulgulu belge var. Biçimli boş paragraflar kaynak konumuyla tutuluyor. Sıkı kaynak denetiminde 144 kayıt da engelli. Kapsam incelemesi, şablon önizleme uygunluğu ve aktarım onayı ayrı. Sonraki adım kalan hizalama farklarını blok bazında ayırmak.

## P28 ara kontrolü ve genel doğrulama

- Yerel 65632c10 üzerine commit edilmemiş değişiklikler. GitHub main son kontrolde acb4b720. Ana kopyaya dokunulmadı. Yerel teslim için kayıtlı dört özet yeniden eşleşti.
- npm run lint geçti. npm test ilk denemede Node yolundaki boşluk nedeniyle sahte PDF aracını başlatamadı. Aynı Node 22.23.3 çalıştırılabilir dosyası boşluksuz özel geçici yola kopyalanıp cmp ile doğrulandı. Tekrarda 1791/1791 geçti. Sentetik imzalı paketin CLI üzerinden yeni dizine çıkarılması da geçti.
- İki yeni kökte yapısal açılış ve değişiklik denemeleri geçti. Yeni üretimde onaylı görselin zamanı yerleştirme öncesi ZIP hassasiyetine ayarlanır ve yeniden açılışta kıyaslanır. Yeni paket manifestinde saklanır. Yerel teslimde eski özel biçim bağımsız envanterle sınandı. Canlı Adobe açılışı, eski klasörden bağımsızlık, tüm şablon varlıklarının taşınması ve baskı onayı açık.
- Bağlı MCP oturumu inceleme anında proposals ve inbox için false döndürdü. Uygulamayı P26 çalışma kopyasına bağlı izole pilotla eşleştirmeden mevcut oturumu bu sürümün kabulü olarak kullanma.


735673b6 sürümünden üretim derlemesiyle izole yerel pilot başlatıldı. MCP gelen kutusu ve öneriler etkin. Üç Word kopyası ve bir IDML görüldü. Eşleştirme kullanıcı tarafından bildirildi. Proje talebini get_proposal_status üzerinden kontrol et. Yeni Word taraması 144 türev kopyayla çalıştı. 183 paragraf eşleşti.


### P29–P31 • profil ve seçim

Profil özeti yayın kimliği, dönem, sürüm, kural ve gerçek referans baytlarını bağlar. Şablon seçiminde ortak Story ve puan eşitliği editöre döner. Pilot hâlâ 735673b6 üretim derlemesiyle çalışıyor.


### P32–P35 ve P37 • ölçüm

Bölüm sırası, sayfa maliyetleri, taşma geri alımı ve görsel kanıt denetimleri eklendi. Tip kontrolü ve 36 hedefli test geçti.


### P36, P38–P40 • yerel deneme

Yerel STDIO MCP üç yazıyı 51, 78, 54 blokla okudu. Aynı istek anahtarı dolu kuyrukta da çözüldü. 35 sentetik tarayıcı testi geçti. Kurtarma kaydının milisaniye ayırıcı farkı düzeltildi. Pilot IDML incelemesi 112 görsel çerçevede 105 kayıt ve 84 ayrı ad buldu.

Birleşik yerel koşu 1803/1803 birim ve sözleşme testi, 35/35 tarayıcı testi ve tip denetimi geçti. Node 22.23.3 boşluksuz geçici konumda doğrulandı. Yerel CodeScene incelemesinde puan verilebilen seçili değişikliklerde alt sınır 7,9 oldu.


### P26.1 ve V06 — bağlantı karşılaştırması

105 kayıt ve 84 farklı bağlantının adı, SHA-256 değeri ve tarihi yerel teslimle eşleşti. Başka bir kopyada bir eksik, bir yanlış dizin ve bir çakışma bulundu. Üçüncü kopyada 103 aynı, bir tarih farkı ve bir içerik farkı bulundu.


### P36 ve P40 — boş pilotta onay erişimi

İzole boş tarayıcı testi ve 35 standart Playwright testi geçti. Ön yüz derlendi, eski statik varlıklar ve çalışan sunucu korundu.


### P27 ve V01 — açıklama etiketleri

144 kopyada 13 hizalama uyarısından 11 yer imi ve bir görsel eşleştirildi. Bir alternatif içerik farkı kaldı. 183 pilot paragraf eşleşti.


### P27 ve P36 — Word klasörü

144 kayıt, 138 farklı SHA-256. MCP 18 sayfada 144 referansı korudu. Tekil özetler üzerinden 65 önizleme, 54 yapısal inceleme, 18 ek engel ve bir boş kaynak bulundu.


### P28 — geçmiş teslimin kurtarılması

Gerçek arşiv ve başvuru dosyalarının doğrulanmış kopyalarından iki farklı köke çıkarma başarılı. Her kökte 87 ayrı dosya ve 84 bağlantı zamanı bağımsız ölçüldü. 1809 test ve lint geçti.


### P26.2 ve P37 — prova fontları

İki kurtarma kökündeki PDF kopyalarında 28 kaynağın tamamı alt küme olarak gömülü. Dört kayıtta açık Unicode haritası yok. Uyarıdaki PostScript adı iki kayıtta tam eşleşti ve ikisi de gömülü.


### P38 ve V12 — 31 Aralık 2026 duraklama kaydı

1815 test ve lint geçti. Önceki tarayıcı denetiminde 35 standart ve bir boş pilot senaryosu geçti. Son P38 diliminden sonra tarayıcı testleri yinelenmedi.


### P26.1 — türev kapatıldıktan sonra bağlantı denetimi

Yalnız bu işte hazırlanmış JPEG ve PNG kopyaları için kapatmadan önce ve yeniden açılışta kimlik, bayt ve tarih doğrulaması eklendi. Kayıp dosya ve tarih geri kazanım sayıları imzalı kayda ve prova incelemesine taşındı.


### P29–P30 — önceki sayı adayları

86–88 için 15 INDD kopyası dokuz farklı özete sahip. Tüm adaylarda sırasıyla 2, 3 ve 4 farklı içerik var. Yalnız ana adı taşıyan altı kayıtta 1, 1 ve 2 farklı içerik var. 89 analize alınmadı.


### P36 ve P40 — çevrimdışı hazırlık

Yeni production_doctor çıktısı salt dosya özellikleri üzerinden varsayılan işlem deposunu, pdfinfo ve pdftotext varlığını bildirir. Yeni sunucuda depo eksikse Adobe aşamasından önce editörü uyarır.


### P27 — Word önizlemesi ve inceleme nedenleri

138 farklı SHA-256 doğrulandı. Önizleme dışında 56 editoryal yapı, 4 bölüm düzeni, 4 yer imi, 3 yazı yönü, 3 karmaşık yazı biçimi ve 1 okunamayan kayıt var.


### P28 — birden çok çerçevede aynı bağlantı

Eski özel teslim iki bağımsız geçici kökte yeniden doğrulandı. Her kökte 87 öğe ve 84 tarih eşleşti. Adobe taşınabilirlik doğrulaması açık.
