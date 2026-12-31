# Açık üretim sorunları

1. src/server/native-issue-delivery.ts yalnızca onaylı görselleri taşır. Eski şablon bağlantıları kapsam dışında kalabilir. Yeni paketler görsellerin tarihini manifestte tutar. Standart ZIP araçlarında zaman dilimi farkı kalabilir. Eski makbuzda yerel açılış tarihi yoksa paketleme anındaki tarih yalnız yapısal kanıttır. relocationVerified değerini yerel yeniden açma kanıtı olmadan yükseltme.
2. tools/native-inspector/extendscript/folioweave-host-runtime.jsx içindeki belge font listesi, belgeye özel font kullanan metin aralıklarıyla çelişebilir. Kullanılan fontun PostScript adını, durumunu, konumunu, ilgili metin aralıklarını ve prova kanıtını ayrı raporla. Kullanım sayımları eklendi. PDF gömme kanıtıyla birleştirme ve canlı doğrulama açık. Eksik fontları topluca görmezden gelme.
3. Yerel işlem zaman aşımı uygulamanın işlemi bıraktığını kanıtlamaz. Tekrar çalıştırmadan önce günlük, belge, türev ve bekleyen istekleri uzlaştır.
4. Dizgi düzeltmeleri pilotun çerçeve ölçüleri ve kaynak boşluklarına özgüydü. Sayfa numaralarını, Story kimliklerini veya satır aralıklarını ürüne sabitleme. Paragraf veya imza silme. Kaynak imzası ve kenardaki yazar adı birlikte görünüyorsa editöre göster.
5. Word derlemesi tam içerik sadakatini kanıtlamaz. 144 girdiden biri boş, 143 derlendi, bunların 56'sı inceleme istedi. Hangi dosyanın son editoryal sürüm olduğunu sıralamadan çıkarma.
6. Mevcut 89. sayı görüldü. Gelecekteki kör denemede yalnızca önceki sayılardan kurallar çıkar. Mevcut eşlemeleri ve hedef sayfadaki verileri modele veya planlayıcıya girdi olarak verme. Tamamen bağımsız kabul için daha önce görülmemiş bir sayı da kullan.


Yan parça metni ve yer imleri artık ayrı uyarı verir. Bu metinler için aktarım onayı verilmedi. Geçici pilotta eşleştirme, proje onayı ve yerel çalıştırma farklı işlemlerdir.


### P29–P31 • profil ve seçim

Eski profile dayalı planlar yeni profil özeti olmadan yeniden onay ister. Gerçek INDD → IDML dışa aktarma köprüsü ve hangi 88. sayı sürümünün kullanılacağı açık. 89 eşlemelerini referans alma.


### P32–P35 ve P37 • ölçüm

Yapısal boşluk maliyetleri dizgi kanıtı değildir. Bir fiziksel sayfayı paylaşan yazılar mümkün. Yayın kararı editörde kalır.


### P36, P38–P40 • yerel deneme

P39 recover-latest her çağrıda en fazla 12 nesli dener. nextCursor verilirse aynı kasa ve ayrı hedef ile devam edilir. Kasa ad listesi değişirse baştan tara. Kurtarılan dizin etkinleştirilmez, eski yetkiler kullanılmaz.


### P26.1 ve V06 — bağlantı karşılaştırması

128 MiB üzerindeki adaylar ölçülmez. İçe aktarma sınırı değişmedi. Karşılaştırma aynı IDML özeti ve önceki ölçüm gerektirir. Başvuru değeri editör onayı veya dosya güvenilirliği kanıtı değildir.


### P36 ve P40 — boş pilotta onay erişimi

Sentetik tarayıcı onayı gerçek talep için yetki vermez. Yerel sunucunun arka ucu daha önceki derlemede. Eşleştirme bellekte tutulduğu için yeniden başlatılmadı.


### P27 ve V01 — açıklama etiketleri

144 belgenin katı inceleme durumu değişmedi. 68 önizleme, 19 engel, 56 ayrı kapsam incelemesi ve bir boş kaynak var. Önizleme aktarım izni sağlamaz.


### P27 ve P36 — Word klasörü

Özet tekrarı yayın kararı değildir. Aynı baytları içeren kaynaklar ayrı referanslarla listelenir. Bütün önizlemeler onaysızdır.


### P28 — geçmiş teslimin kurtarılması

Eski teslim için özgün tarihler ayrı güvenilir klasörden okunur. Kaynak olmadan Adobe açılışı ve başka bilgisayara taşıma kanıtlanmadı. Yeni paketlerin bağlantı kapsamı ayrıca sınırlıdır.


### P26.2 ve P37 — prova fontları

Gömme sayımı glif doğruluğunu, yerel font yüklemesini, sayfa bazında doğru kullanımı veya lisansı ispatlamaz. Önceki kaydın font uyarısı kaldırılmadı.


### P38 ve V12 — 31 Aralık 2026 duraklama kaydı

Yeniden paketleme gerçek editör revizyonu değildir. İki proje talebi de süresi dolarak kapandı. Canlı Adobe kabulü ve gerçek proje kurtarması bekliyor.


### P26.1 — türev kapatıldıktan sonra bağlantı denetimi

Kurtarma, aynı çalışma içinde onaylı baytları mevcut ve Links klasörü değişmemiş türevlerle sınırlıdır. Dışarıdaki dosyalar değiştirilmez. Kayıp klasör veya değişmiş içerik otomatik düzeltilmez. Gerçek Adobe koşusu yapılmadı.


### P29–P30 — önceki sayı adayları

Aynı sayının alternatif sürümü, farklı sayıda aynı dosya ve değerlendirme kopyası kanıt olarak kabul edilmez. Envanter yalnız belirtilen adayları kapsar. INDD aktarma izni vermez.


### P36 ve P40 — çevrimdışı hazırlık

Depo varlığı, SQLite içeriği, kimlik, yazıcı kilidi veya kullanıcı yetkisinin doğrulandığını göstermez. Canlı Adobe işlemi yapılmadı.


### P27 — Word önizlemesi ve inceleme nedenleri

Önizleme kapsamı 68’den 73’e çıktı. Word biçimlerinin şablonla değiştirilmesi ayrıca editör onayı gerektiriyor. Bu tarama Adobe çıktısını doğrulamaz.


### P28 — birden çok çerçevede aynı bağlantı

Eski teslim deneyi güvenilir tarih kaynağına başvurdu. İki klasöre çıkartmak kaynaklar çevrimdışıyken InDesign açılışının kanıtı değildir.
