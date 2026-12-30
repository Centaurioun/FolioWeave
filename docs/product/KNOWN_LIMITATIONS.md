# Açık üretim sorunları

1. src/server/native-issue-delivery.ts yalnızca onaylı görselleri taşır. Eski şablon bağlantıları kapsam dışında kalabilir. Sabit ZIP tarihi, çıkarılan dosya baytları aynı kalsa da InDesign güncellik uyarısı oluşturabilir. relocationVerified değerini yerel yeniden açma kanıtı olmadan yükseltme.
2. tools/native-inspector/extendscript/folioweave-host-runtime.jsx içindeki belge font listesi, belgeye özel font kullanan metin aralıklarıyla çelişebilir. Kullanılan fontun PostScript adını, durumunu, konumunu, ilgili metin aralıklarını ve prova kanıtını ayrı raporla. Eksik fontları topluca görmezden gelme.
3. Yerel işlem zaman aşımı uygulamanın işlemi bıraktığını kanıtlamaz. Tekrar çalıştırmadan önce günlük, belge, türev ve bekleyen istekleri uzlaştır.
4. Dizgi düzeltmeleri pilotun çerçeve ölçüleri ve kaynak boşluklarına özgüydü. Sayfa numaralarını, Story kimliklerini veya satır aralıklarını ürüne sabitleme. Paragraf veya imza silme. Kaynak imzası ve kenardaki yazar adı birlikte görünüyorsa editöre göster.
5. Word derlemesi tam içerik sadakatini kanıtlamaz. 144 girdiden biri boş, 143 derlendi, bunların 56'sı inceleme istedi. Hangi dosyanın son editoryal sürüm olduğunu sıralamadan çıkarma.
6. Mevcut 89. sayı görüldü. Gelecekteki kör denemede yalnızca önceki sayılardan kurallar çıkar. Mevcut eşlemeleri ve hedef sayfadaki verileri modele veya planlayıcıya girdi olarak verme. Tamamen bağımsız kabul için daha önce görülmemiş bir sayı da kullan.
