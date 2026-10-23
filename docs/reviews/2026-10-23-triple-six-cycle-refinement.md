# FolioWeave Studio — Üç Aşamalı Six-Cycle Iterative Refinement

**Tarih:** 23 Ekim 2026  
**Durum:** Bağımsız rapor eleştirisi ve karar sentezi; entegrasyon veya gerçek Adobe/InDesign testinin tamamlandığı iddia edilmez.  
**Kaynak paketi:** Kullanıcının `local.zip` dosyası; içindeki `artifacts/goal-2-parallel/{codex,antigravity}/agents/` altındaki 12'şer aday raporu ve her iki sistemin `synthesis/` altındaki dokuzar sentez belgesi.  
**Ek doğrulama:** GitHub'dan kaynak kod okunarak Nutria'nın `ExpressBridgeServer.ts`, Audit MCP'nin `src/preflight/summarise.ts`, mjbooth `transformEngine.js`, idmlkit README ve FolioWeave'in mevcut `packages/contracts/src/index.ts` / `packages/renderer-contracts/src/index.ts` kontrol edildi. **Hiçbir yeni üçüncü taraf uygulama çalıştırılmadı.**

## 0. Araştırma yöntemi ve kanıt hiyerarşisi

Bu değerlendirme, Superpowers'ın `brainstorming`, `dispatching-parallel-agents`, `receiving-code-review`, `systematic-debugging`, `writing-plans` ve `verification-before-completion` becerilerinin metodolojik ilkelerini kullanır. Yeni yazılım uygulanmadığı için TDD ve uygulama worktree becerileri icra edilmedi. Ayrıca bu inceleme için yeni alt ajanların gerçekten çalıştırıldığı iddia edilmez; yüklenen iki bağımsız ajan çalışmasının sonuçları karşılaştırılmıştır.

**Kanıt merdiveni:**
1. Dosya varlığının ZIP içinde doğrudan doğrulanması.
2. İlgili ajan raporunda kod yolu veya işlev adıyla desteklenmiş statik gözlem.
3. İncelenen upstream/FolioWeave kaynak koduyla ayrıca doğrulanan gözlem.
4. Mantıksal mimari çıkarım — *deneysel olarak doğrulanmamış*.
5. Gerçek macOS/Adobe InDesign/özel dergi testleri — **bu çalışmada yapılmadı**.

Ajanların raporları ortak upstream repoları ve önceden hazırlanmış aday dosyalarını kullanıyor: iki sistemin aynı karara varması faydalı sinyaldir, ama iki tamamen bağımsız deneysel doğrulama değildir.

## 1. Codex raporu: yeniden uygulanan ayrı altı döngü

### C1 — Gerçek ürün sonucu / başlangıç hipotezini daraltma
**Başlangıç:** 12 proje = 12 potansiyel entegrasyon.  
**Karşı kanıt:** Kendi IDML ve DOCX parser'ımız, Zod sözleşmemiz, aktif/orphan Story kontrolümüz ve geçici renderer adaptörümüz zaten mevcut. Üçüncü taraf kütüphanelerin çoğu bu işlevleri çoğaltır; asıl eksik native doğruluk, geometri ve editoryal üretim köprüsü.  
**Revizyon:** Aday listesini «işe yarayan bağımsız yetenekler» olarak yeniden tanımla: salt okunur native metadata, native prova/taşma, şeffaf audit, grup geometrisi, kontrollü edit.  
**Değişen karar:** Codex'in iki yazıcı MCP'yi karşılaştırma kararı korunur; ancak **ilk native deneye yazma değil, read-only native metadata exporter eklenir**.

### C2 — Sınır minimizasyonu / gereksiz soyutlama
**Başlangıç:** NativeInspectionAdapter + NativeAuditProvider + ApprovedNativeExecutor gibi çok sayıda arayüz ilk günden oluşturulabilir.  
**Karşı kanıt:** `RendererAdapter`, `EditOperation`, `RenderJobRequest` ve `validateStoryTarget` zaten var; henüz üretim çalıştırma kanıtı yok. Bağımsız soyutlama sayısı gereğinden fazla artarsa ilk deneyin başarısı ölçülemez.  
**Revizyon:** Bir tipli **NativeJobEnvelope**, read-only `inspect`, `measure`, sonra uygun olursa write `place`, `export` yetenekleri; audit kapsamı ayrı sonuç türü. Eski sözleşmeleri sürümleyerek genişlet.  
**Değişen karar:** Codex'in API'si genel olarak korunur fakat **yeni yedi servis yerine mümkün olan en küçük adapter protokolü** önce denenir.

### C3 — Güvenlikte doğrulanmamış varsayımı ayıklama
**Başlangıç:** FolioWeave onayı ve SHA kontrolü yeterli; adapter isteği aldığı gibi çalışabilir.  
**Karşı kanıt:** Mevcut `EditOperationSchema` içindeki `preconditions` ve `preserve` kayıtlarını `validateStoryTarget` gerçekten yorumlamıyor; sunucuda istemci kaynaklı `userApproved` tam bir kalıcı yetki kaydı değil. Nutria HTTP bridge belirlenmiş token yoksa autentikasyon olmadan `/execute` sunuyor.  
**Revizyon:** `NativeJobEnvelope` kabulünden önce **semantik precondition evaluator**, sunucuda kalıcı-onay kaydı, approved operation digest, hedef dosya/stale-version kontrolü ve her yürütme için benzersiz işlem kimliği.  
**Değişen karar:** Native adapter seçimi güvenlik altyapısından sonra; güvenli `inspect` yolu read-only yapılabilir ama gizli dosya erişimi de yetkilendirilmeli.

### C4 — Gerçek içerik sadakati: DOCX ↔ Story
**Başlangıç:** Word dosyası yerleştiğinde metin korunmuştur.  
**Karşı kanıt:** `.docx` ZIP byte hash'i ile InDesign Story metni karşılaştırılamaz. `docx-core`'da tablolar düzleştiriliyor, inline stil aralıkları her zaman açık pozisyonlarla tutulmuyor. Native InDesign Word Place farklı içe alma politikaları kullanabilir.  
**Revizyon:** Kaynak içerik için Unicode-safe segment/run referansları, dipnot/tabloları içeren **loss-aware content ledger**; native çıktıdan çıkarılan metin ve stil işaretlerini kaynakla ayrı alanlar üzerinden karşılaştır.  
**Değişen karar:** `placeManuscript` testi artık yalnızca taşma değil, semantik ve tipografik sadakat testidir.

### C5 — Kaynak incelemesinden ölçülebilir deney tasarımı
**Başlangıç:** Nutria ve Zach'in çok sayıda MCP aracı olduğundan her ikisi de yeterli.  
**Karşı kanıt:** Araç sayısı doküman kimliği, font uyumu, hata sonrası belirsiz işlem durumu, native Word stilleri veya güvenli geri dönüşü kanıtlamaz.  
**Revizyon:** Ortak test matrisi: yanlış hedef belge; kaynak hash değişmedi mi; import etti mi; font/link; Story devamı; export; disconnect; idempotency; native metin ledger; aynı InDesign sürümü, aynı özel kopyalar.  
**Değişen karar:** **Nutria/Zach/küçük özel prototip** üçüncü seçeneği aynı kabul kapılarıyla kıyaslanmalı, fakat bu üçü aynı anda yazmamalı.

### C6 — Codex için rafine karar
**Kabul:** FolioWeave-owned, sürümlü ve denetlenebilir sözleşme; ilk read-only native oracle; yetki kapısı; geometri altın veri seti; bağımsız audit katmanı; Nutria–Zach sonuçları olmadan kazanan ilan etmeme.  
**Ertelenen:** DesignCraft engine, ağır ML servisleri, 12 deponun doğrudan kopyalanması, Adobe dışı rendering'i native proof diye işaretleme.  
**Yeni bulgu:** Codex raporu native adaptör arayüzünü doğru yere koyuyor, fakat *ilk operasyon türünün salt okunur referans veri toplama* olmasının değerini yeterince öne çıkarmıyor.

## 2. Antigravity raporu: yeniden uygulanan ayrı altı döngü

### A1 — Kesin hüküm yerine hipotez
**Başlangıç:** Antigravity'nin yaklaşık 200 satırlık, 7 komutlu `InDesignNativeDriver` çözümü hem en güvenli hem en ucuz çözüm.  
**Karşı kanıt:** 7 API komutu ile güvenli uygulama kapsamı aynı şey değil. Uygulama yaşam döngüsü, dosya izinleri, belge kimliği, native host sürümleri, hatada belirsiz kalmış mutation, kilitler, loglar, kaynakla mapping ve testler 200 satırın dışına taşar.  
**Revizyon:** Küçük özel native köprü **üçüncü pilot adayı**, kanıtlanmış kazanan değil. Kod satırı sayısı değil test edilen güvenlik/fidelity/TCO belirleyici.  
**Değişen karar:** Nutria ve Zach denemeden kesin reddedilmez.

### A2 — Gerçek teknik güvenlik: sabit JSX yeterli mi?
**Başlangıç:** Statik ExtendScript şablonları, genel MCP yerine doğrudan güvenli yürütme sağlar.  
**Karşı kanıt:** Sabit script de yanlış belgeye veya yanlış Story'ye uygulanabilir; `%s` yerine parametre kaçış sorunları oluşabilir; script host modal uyarı üretir, işlem bitmiş ama yanıt kaybolmuş olabilir. «Headless JXA» çağrısı GUI uygulaması InDesign'ı gerçekten headless sunucu yapmaz.  
**Revizyon:** Script metninin sabit olması yalnızca bir riskin önlemi. Her komut **canonical derivative path + native document identity + immutable original hash + operation digest + approval + post-verify** ile bağlanmalı. IPC/child process de yetki sınırıyla korunmalı.  
**Değişen karar:** “Güvenli özel adapter”den “test edilirse güvenli olabilecek en dar adapter”e geçilir.

### A3 — Üçüncü taraf kodu yeniden kullanmak mı, sıfırdan yazmak mı?
**Başlangıç:** Audit MCP'nin `summarise.ts` dosyasını hemen kopyalayıp doğrudan `packages/contracts/audit.ts` içine koyabiliriz. idmlkit XML regex string surgery 80 satırdır.  
**Karşı kanıt:** `summarise.ts` gözlemlediğim kaynakta `./types.js` türlerini import ediyor; gerçek native preflight sonuçlarının biçimini ve kapsamını doğru ele alması gerekiyor. Öte yandan regex/surgical patch operasyonu XML escape, çoklu aynı run, text style sınırı, UTF-8, ZIP merkezi dizin ve InDesign gerçek font reflow sorunları taşıyor.  
**Revizyon:** **Önce test güdümlü FolioWeave audit sonucu şeması**, ardından lisans uygunsa ilgili upstream modülünün kapalı kapsamlı uyarlaması veya temiz yeniden yazımı. IDML mutasyonunda yalnızca tanımlı Story-run hedefleri, yeni türev ZIP, XML/ZIP parse ve native açılabilirlik kontrolü.  
**Değişen karar:** “Doğrudan kopyala” → “contract-first + sınırlı seçici entegrasyon”.

### A4 — Lisans ve görsel analizde siyah-beyaz düşünceyi terk
**Başlangıç:** AGPL = mutlak yasak; HURIDOCS ve DocLayout-YOLO editoryal metni kesin bozar; IDML %100 kusursuz kaynak.  
**Karşı kanıt:** AGPL kullanım/dağıtım biçimine bağlı yükümlülükler taşır, her durumda tek sonuç üretmez. Görsel bölge tespiti yalnızca read-only analitik sinyal olarak kullanılabilir; OCR veya reading order çıktısına editoryal yetki verilmedikçe metin bütünlüğünü kendi başına bozmaz. IDML dosyasındaki ham koordinatlar, grup dönüşümleri, master override'ları ve font kompozisyonu çözülmeden 'mutlak görsel gerçek' değildir.  
**Revizyon:** HURIDOCS **opsiyonel, yerel ve salt okunur benchmark**; DocLayout-YOLO **lisans/model hakları incelemesine kadar entegre edilmez**, offline karşılaştırma gerektiğinde ayrıca değerlendirilir.  
**Değişen karar:** “Yasak” → “ölçülen faydaya ve lisans koşullarına bağlı kapsam”.

### A5 — Büyüklük ve performans sayılarının kökenini sorgula
**Başlangıç:** 20 satır affine, 60 satır audit, 80 satır mutasyon, 200 satır driver; 15 ms IDML ve 13,5 s ML performans farkı karar için yeterli.  
**Karşı kanıt:** Bunlar kaynak kod incelemesinden otomatik olarak elde edilen eşit koşullu FolioWeave benchmark'ı değil. Eksik özellikler, bellek ve kaynak testleri, WYSIWYG farkları, yanlış objeye metin yazma, orijinal dosya onayı maliyeti yok.  
**Revizyon:** **SLOC ve sahipsiz performans sayıları çıkarılsın veya açıkça upstream/varsayım olarak işaretlensin.** Karşılaştırma metriği: geçerli dosyalarda doğruluk, designer correction minutes, orijinal korunması, total cost of ownership, rollback/unknown-state başarısı.  
**Değişen karar:** Sıfır yeni bağımlılık bir *tasarım hedefi*, katı ürün gereksinimi değil.

### A6 — Antigravity için rafine karar
**Kabul:** Dar capability allowlist, native yazma/okuma ayrımı, Audit MCP ölçüm-kapsamı ilkeleri, kendi affine dönüşüm motoru, mevcut Zod ve Story kontrollerini geliştirme, güçlü private-data sınırları.  
**Düzeltilen:** `validateStoryTarget` **zaten var**; yeniden yazılması değil eksik `preconditions`, `preserve` ve kalıcı approval mantığı gerekir. Native PDF'nin aynı byte hash olması görsel eşdeğerlik testi değildir. `Story`'deki metin, `.docx` ham byte hash'iyle değil düzenlenmiş metin/biçimleme ledger'ıyla karşılaştırılır.  
**Ertelenen:** 200 LOC güvencesi, mutlak AGPL yasağı, tüm ML'nin reddi, “headless” iddiası, kontrolsüz regex IDML write-back.

## 3. Nihai kararlar: ÜÇÜNCÜ bağımsız altı döngü

### F1 — Amaç fonksiyonunu değiştir: çalışan API değil, editoryal fayda
**Başlangıç kararı:** Bir native engine bağlanır ve PDF üretilirse önemli bir özellik tamamlanır.  
**Eleştiri:** FolioWeave'in gerçek amacı editoryal mizanpaj hazırlama süresini azaltmak ve mevcut tasarım karakterini korumak; PDF üretimi tek başına bu amacı ölçmez.  
**Revizyon:** Üç ayrı sonuç metriki: **(a)** kaybolmayan metin ve bağlamsal stiller, **(b)** InDesign/PDF geometrik-baskı doğruluğu, **(c)** tasarımcının onaylanmış sayfa başına düzeltme süresi. Her test bu metriklerden en az biriyle ilişkilendirilmeli.  
**Son karar:** Yararsız doğrulama özelliklerine değil, gerçek tasarımcı iş akışına öncelik.

### F2 — Devrimci adım: READ-ONLY NATIVE ORACLE
**Başlangıç kararı:** Goal 3'ün ilk büyük testi DOCX yerleştirme ve native PDF dışa aktarma.  
**Eleştiri:** IDML geometri hatası çözülmeden gerçek metin yerleşimini değerlendirmek, yanlış etiketi taşıyan frame ve sayfa referanslarıyla deney yapmak anlamına geliyor.  
**Revizyon:** **İlk native InDesign testi salt okunur metadata exporter** olsun: belge adı/yolu ve sürümü, sayfalar/spread'ler, gerçek native frame bounds, parent group, Story ID/`parentStory`, master override bilgisi, stil kaskadı, overset, link/font durumu. Bunları authorized derivative veya kilitli read-only test örneğinden çıkarıp JSON üretsin.  
**Son karar:** Bu exporter bir **native doğruluk ölçüm oraklıdır**, otomatik layout yazıcısı değil. IDML parser için referans/ground truth ve ilerideki adapter için hedef kimlik sınaması sağlar. Native çıktı okumak dosyaya yazmaktan düşük risklidir ama InDesign'ın dosyayı açmasının yan etkileri ölçülmelidir.

### F3 — Design DNA: geometry-first + source provenance
**Başlangıç kararı:** 50 sayıdan ortalama font, sütun, koordinat çıkarılabilir.  
**Eleştiri:** Grup dönüşümleri, karşılıklı sayfa offset'leri, master override'ları ve era değişimleri çözülmeden bu ortalamalar yanlış sinyallerle dolu olabilir.  
**Revizyon:** 3–5 gerçek izinli IDML+PDF çiftinden etiketli native JSON goldens oluştur. **RawTransform → transform chain → world polygon → page intersection** hattını doğrula; her DesignRule içinde kaynak sayı, sayfa, Story/frame ve güven düzeyi tut. Farklı tasarım dönemlerini ayrı çalış.  
**Son karar:** Geometri doğruluğu altın veriden geçmeden arketip kümelemesi yok.

### F4 — İki aşamalı adaptör seçimi, üç seçenekli deney
**Başlangıç kararı:** Nutria veya Zach direkt adapter olarak seçilmeli; ya da Antigravity'nin 200 satırlık özel adapterı zorunlu.  
**Eleştiri:** İki yaklaşım da gerçek runtime deneyi olmadan ön-kabul içeriyor.  
**Revizyon:** **Aşama A (read-only):** Nutria, Zach ve en küçük özel IPC spike'ı ile aynı gerçek InDesign metadata hedeflemesini karşılaştır. **Aşama B (yazma):** güvenli olanlar arasında onaylı türev üzerinde Word Place, Story flow, PDF proof, crash/unknown-state ölçümü.  
**Son karar:** Tek bir production yazıcı; farklı backendlerin aynı anda orijinal belgeye yazması yasak. Seçim kolay bakım + güvenlik + fidelity + gerçek designer süresi ile yapılır.

### F5 — Kanıt zinciri: “proof produced” ile “verified” farklı
**Başlangıç kararı:** InDesign'dan PDF çıkması `native-app-verified` statüsü için yeterli.  
**Eleştiri:** Native uygulamadan üretilmiş bir PDF'nin bozuk link, eksik font, düşük DPI, taşan Story, yanlış preset veya yanlış doküman kaynağı olabilir.  
**Revizyon:** **NativeArtifactProvenance** kaydı: kaynak/türev SHA, InDesign versiyonu, çıktı PDF/PNG hash ve tip, PDF preset, kullanılan preflight profil ID, rule coverage, Story text ledger status, native backend ve job ID, blocking findings. Çıktı önce `native-produced-unreviewed`, tüm belirlenmiş kontroller geçtiyse `native-app-verified` gibi kademeli sonuç.  
**Son karar:** Prova doğruluğu operasyon başarı yanıtı değil, bağımsız kanıt kümesidir.

### F6 — Fazları yeniden sırala ve gereksiz entegrasyonu ertele
**Başlangıç kararı:** Stage 3'te çoklu üçüncü taraf testlerini aynı anda çalıştırabiliriz.  
**Eleştiri:** Mevcut CI kilit dosyası sorunu, approval/precondition eksikleri, paralel native çalışma riskleri ve 50 sayıdan önce veri saklama eksikleri çözülmedi.  
**Revizyon:** 
1. Önce **A.5.1**: green CI, operation semantics, approval, immutable output policy.
2. Sonra **Goal 3A**: read-only native metadata oracle + IDML geometry goldens. Bu gerçek InDesign gerektirirse yerel Mac'te kullanıcı onaylı deney.
3. Sonra **Goal 3B**: üç backendin aynı goldens üzerinde read-only hedefleme ve yetenek sınaması.
4. Sonra **Goal 3C**: yalnızca yetkisi sabit, türev dosyalarda copyfit ve proof.
5. Sonra **Goal 3D**: ayrı audit coverage ve native proof attestation.
6. HURIDOCS/DesignCraft/YOLO ancak gerçek ürün performansını artırma hipotezi + ölçüm planı varsa.
**Son karar:** Goal 3'e tek bir dev entegrasyon olarak değil, ayrı kabul kapılarına sahip deney paketleri olarak geçilmeli.

## 4. Teknik karar günlüğü

| Alan | Kabul | Şartlı | Reddet / Ertele |
|---|---|---|---|
| FolioWeave asıl çekirdek | Kaynak, Story, DOCX, approval/proof otoritesi | Audit ve native veri şeması genişletmeleri | Üçüncü taraf domain modelinin kaynak otoritesi olması |
| Nutria | Dar IPC/native operasyon pattern | Gerçek backend olarak pilot | Tam 197+ MCP aracı ile serbest kullanıcı/modele script |
| Zach Adobe MCP | ESM modülerliği ve backend seçiminin incelenmesi | Aynı native testte pilot | Aktif belge fallback veya sınırsız script |
| Custom native driver | 3. prototip | Testten sonra seçilir | 200 LOC varsayımını ürün garantisi sayma |
| Audit MCP | Ölçüm kapsamı ve `summarise.ts` şeması | Lisans/bağımlılıklar kontrol edilerek uyarlama | Native kontrol yapılmadıysa 'pass' etiketi |
| mjbooth | Matematiksel yaklaşım ve hata test senaryosu | Bağımsız TypeScript implementasyonu | Lisanssız kod/OTF kopyalama |
| idmlkit | Bağlı run/relink ve ZIP diff kavramları | Hash + read-only source + native proof ile pilot | Kaynağın yerinde değişmesi, regex'e kör güven |
| MoebiusSt | Read-only DOM referans arama yaklaşımı | İlgili Adobe versiyonuna göre indeks | Serbest COM/JXA script açık erişimi |
| HURIDOCS | İsteğe bağlı PDF vektör/görsel çapraz kontrol düşüncesi | Yerel model benchmark'ı | Editoryal metni ML reading-order'a göre değiştirme |
| DocLayout-YOLO | Lisans-gated araştırma | Haklar ve held-out örnekler doğrulanırsa offline test | Şimdiden package/weights gömme |
| DesignCraft | Mimari karşılaştırma | Native InDesign roundtrip goldens | Adobe uyumluluğu ispatı yokken ana renderer |

## 5. Kaynaklar ve ek kontrol listesi

**ZIP içinde:**
- `artifacts/goal-2-parallel/codex/synthesis/{final-feasibility-report, integration-interface-proposals, native-mcp-comparison, six-cycle-iterative-refinement, coverage-and-verification}.md`
- `artifacts/goal-2-parallel/antigravity/synthesis/{final-feasibility-report, integration-interface-proposals, native-mcp-comparison, six-cycle-iterative-refinement, coverage-and-verification}.md`
- Her iki ekip için `agents/01..12` raporları.

**Kodla çapraz kontrol:**
- FolioWeave `packages/contracts/src/index.ts` → `validateStoryTarget` var, `preconditions`/`preserve` ek semantik değerlendirmesi gerekiyor.
- FolioWeave `packages/renderer-contracts/src/index.ts` → `AdobeInDesignUxpRendererAdapter` halen `not-configured`.
- Nutria `src/bridge/ExpressBridgeServer.ts` → token verilmemişse auth middleware yok ve `/execute` arbitrar ExtendScript çalıştırıyor.
- Rusanivsky `src/preflight/summarise.ts` → `./types.js` veri tiplerini kullanıyor; disabled/skipped/unknown ayrımı önemli.
- mjbooth `src/lib/parser/transformEngine.js` → parse hatasında identity fallback; doğrudan kopyalanmamalı (lisans).
- idmlkit README → sayfa-frame mapping, overflow ve geniş gerçek korpus testleri henüz roadmap maddeleri.

**Daha önceki cevapta yapılmış düzeltmeler:**
- PDF eşdeğerliğini byte hash eşitliğiyle kanıtlamak yanlış.
- Ham DOCX byte hash, Story metin eşdeğerliği değildir.
- "AGPL = mutlak yasak" ve "görsel ML = muhakkak kaynak metni bozar" fazla kesin.
- "Sıfır yeni paket + 200 satır" güvenli üretim sonucunu garanti etmez.
- `validateStoryTarget` yeniden yaratılmamalı; mevcut kodun eksik denetimleri güçlendirilmeli.

**Doğrulama sınırı:** Bu değerlendirmede `local.zip` içeriği denetlendi, Markdown'lar okundu ve yukarıdaki sınırlı kaynak kod yolları kontrol edildi. Üçüncü taraf depoları yerel Mac'te çalıştırılmadı, Native InDesign iş akışı ölçülmedi, yeni GitHub PR/commit yapılmadı. Belge bir *geliştirme kararı ve deney planı önerisi* olup uygulanmış ürün değişikliği değildir.