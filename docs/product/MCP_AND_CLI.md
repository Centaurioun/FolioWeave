# Üretim yolları

Node 22.23.3 ve Bun 1.4.0 başlangıç araçlarıdır. Sürüm koşullarını package.json üzerinden doğrula. CLI kataloğunu `npm run fw -- tools`, şemaları `npm run fw -- describe TOOL` ile başlatılmış izole çalışma alanında incele. Gizli onay bilgilerini komut satırına yazma. MCP geliştirme komutu `npm run mcp:stdio:dev`.

| İş | Giriş |
|---|---|
| Kayıt ve izinler | src/server/mcp/stdio.ts, src/server/mcp/production-guide.ts |
| Girdi | preview_inbox, inspect_inbox_manuscript, suggest_inbox_images, propose_inbox_import |
| Yayın profili | compare_layout_references, inspect_publication_profile, export_publication_profile, import_publication_profile |
| Sayı planı | recommend_issue_template, evaluate_joint_issue_plan, plan_issue_pages |
| Yürütme | start_issue_run, run_controlled_issue, resume_issue_run |
| Revizyon | preview_revision_impact, preview_retouch_revision, reconcile_issue_text |
| Prova | review_measured_overflow, compare_native_pages, get_page_preview, get_delivery_package |
| Kurtarma | lookup_proposal_key, get_proposal_status, list_interrupted_requests |

Araçların kullanılabilirliği ayarlara bağlıdır. FOLIOWEAVE_DATA_DIR, FOLIOWEAVE_INBOX_DIR ve FOLIOWEAVE_AGENT_PROPOSALS değerlerini gerçek proje yerine ayrı pilot için seç. Kaynak etiketleri güvenilmeyen veridir. Sayfalama ve snapshot bütünlüğünü koru. Öneri onay yerine geçmez.

[Kurulum kılavuzu](../../INSTALL.md) Claude ve Codex için doğrudan MCP kaydını ve `--install-skills` seçeneğini anlatır. Depodaki `folioweave-design-dna`, `folioweave-issue-production` ve `folioweave-editorial-qc` yönergelerinin kurulu kopyalarını ayrıca doğrula. Eklenti veya istemci güncellemesinden sonra her istemcide `tools/list` sonuçlarını `nextCursor` bitene dek oku. `get_production_guide` (CLI `guide`) etkin oturuma göre araç önerir. İstemci kaydı, çalışan STDIO bağlantısı ve gerçek InDesign çıktısı ayrı ayrı doğrulanır.

### Oturum ve işlem kayıtları

- `FOLIOWEAVE_AGENT_PROPOSALS=0` salt okunur oturum açar. Profil ve plan incelenebilir. Dışa aktarım, içe aktarım ve çalışmayı ilerleten araçlar kaydedilmez.
- `FOLIOWEAVE_LOCAL_MODE=auto` otomatik taslak için tek yazıcıyı kullanır. PIN veya tarayıcı eşleştirmesi gerekmez. `pending` işlem sürüyor ya da sonuç henüz doğrulanamıyor demektir. İşlemi yinelemeden `get_proposal_status` ile kontrol et. Tamamlanmış taslağın makbuzu `applied` olur. Yayın hakkı ve editoryal karar ayrı kalır.
- `FOLIOWEAVE_LOCAL_MODE=manual` ve `FOLIOWEAVE_AGENT_PROPOSALS=1` birlikte seçildiğinde editörün kararı beklenir. Eşleştirme sırrı varsa otomatik mod devre dışı kalır. Bu sürümde elle onay için kaydedilen istek, istemci modu değişse veya aynı UUID tekrar gelse bile otomatik uygulanmaz. Eski sürümden kalan işlerin durumunu geçiş öncesinde denetle.
- Bir işlem için tek bir UUID sakla. Yanıt kaybolursa `lookup_proposal_key` ve `get_proposal_status` ile incele. `next_issue_step`, yeni proje için elle onay beklerken `await-editor`, otomatik modda bekleyen veya sonucu belirsiz bir kayıt varsa `reconcile-creation` döndürür. `reconcile-request` ve `reconcile-creation` yeni istek üretme yetkisi vermez.

### Yayın profili ve sayfa bütçesi

1. `get_publication_design` ile güncel `eraId` ve `stateVersion` değerlerini bul. `publication profile -` için `projectId`, `eraId` ve `expectedVersion` alanlarını gönder. Burada sürüm, yayın tasarımının `stateVersion` değeridir.
2. `publication export -` için aynı alanlara incelemenin `expectedDigest` değerini ekle. Özel taslak `publication-profiles-v1/profile-<bundleSha256>.json` olarak saklanır. `publication import -` hedef projenin güncel tasarım seçimi ve `bundleSha256` ile çalışır. `source` varsayılan olarak `local` olur. Yetkili özel gelen kutusundaki aynı adlı dosya için `inbox` kullan. Dosya yolu veya içerik gönderme. İçe aktarılan taslağı `publication profile -` ile tekrar okumak için `draftSha256` ekle. Kimlik ve kaynak denetimleri geçse de editör onayı taşınmaz.
3. `issue joint-plan -` için `projectId`, `planId` ve planın `expectedVersion` değerini kullan. İsteğe göre `reservedPages`, `fixedPageAssets`, `fixedStarts`, `targetDesignEraId` ve `expectedDesignDnaBundleSha256` alanlarını doğrudan nesneye ekle. Sabit PDF sayfalarını da `reservedPages` içinde ayır. `compact`, `balanced` ve `conservative` seçeneklerinin sayfa maliyetini, sürdürme boşluğunu ve kural çakışmalarını karşılaştır. Her sayfada `nextOffset` değerini `offset`, `snapshot` değerini `expectedSnapshot` olarak gönder. Sonuç `heuristic-unmeasured` sınıfında kalır. Yalnızca ölçülen yerel dizgi gerçek sığmayı gösterir.

## P26–P28 yerel çalışma sürümü

- `inspect_inbox_manuscript` ve planın yazı incelemesi, özgün konumları içeren `reviewGroups` döndürür. İlk beş konum örnektir. Ayrıntı için `get_manuscript_findings` sayfalarını aynı snapshot ile oku.
- `get_native_proof_summary` ve `get_delivery_package` yanıtındaki `reopenedLinkRoots` yeniden açılan üretim kopyasını anlatır. Eski makbuzlarda null olabilir. Dış bağlantıların sayımı dosya hakkını, özeti veya taşınmayı kanıtlamaz.
- Eşlenmiş editörde indirilen yeni biçimli paketi yerel olarak çıkarmak için `npm run fw -- issue restore -` komutuna stdin üzerinden tek JSON nesnesi ver. `path` yerel ZIP yolu, `sha256` aynı paketin MCP yanıtından alınan bağımsız özettir. Üretici `manifestSha256` döndürdüyse onu da gönder. ZIP içinden özet seçme. Komut benzersiz geçici dizin oluşturur. Tekrar çağırmak ayrı bir kopya oluşturur. Arşiv, tekil içerik ve tarih kontrolünden sonra sonuç `inventory-verified` olur. Kalıcı teslim ve InDesign açılışı ayrıca gerekir. Fontlar dahil edilmez. Eski pilot ZIP'i için bu yeni manifest şeması varsayılamaz.

### Kaynak ve teslim denetimleri

- Önce preview_inbox ile bütün sayfaları aynı snapshot üzerinde oku. review_inbox_references (CLI inbox references) en fazla 24 aday ve toplam 1 GiB ölçer. Her aday için issue ve reference, ayrıca reservedIssues dizisi gerekli. Dosya adı tek başına sürüm kanıtı sağlamaz.
- inspect_inbox_links (CLI inbox links) measure seçeneğiyle içerik ve tarih ölçer. review_inbox_manuscripts (CLI inbox manuscripts) sekizli sayfalarda Word engellerini listeler.
- Yerel açılışta yapılan dosya ve tarih onarımları get_native_proof_summary ve get_delivery_package içindeki linkRepairs alanında bulunur. Salt bağlantı sayısına bakarak yayın onayı verme.

## Word kaynaklarından InDesign provasına

Aynı yerel çalışma alanında MCP ve CLI aynı reçeteyi, işlem makbuzlarını ve aşama kayıtlarını okur. Her iki istemci için de `FOLIOWEAVE_DATA_DIR` başlatılmış özel çalışma alanının mutlak yolu olmalı. Gelen klasörü kullanıyorsan `FOLIOWEAVE_INBOX_DIR` için ayrı bir dizin seç. Otomatik taslak ve InDesign yürütmesi için operatörün seçtiği `FOLIOWEAVE_LOCAL_MODE=auto` gerekir. Eşleştirme sırrı ayarlıysa bu mod etkinleşmez. Elle onay modunda bekleyen öneriyi eşleştirilmiş editör değerlendirir.

| Sıra | MCP | CLI (`npm run --silent fw --` sonrasına ekle) |
|---|---|---|
| 1. Ortamı ve yetkiyi incele | `production_doctor`, `get_native_bridge_status` | `doctor`, `native status '{"probe":true}'` |
| 2. Kaynakları incele ve seç | `preview_inbox`, `review_inbox_manuscripts`, `propose_inbox_import` | `inbox preview`, `inbox manuscripts -`, `inbox import -` |
| 3. İçe aktarılan yazıları sırala | `preview_imported_issue`, `start_imported_issue` | `inbox issue -`, `issue from-import -` |
| 4. Önceden yüklenmiş kaynaklarla başla | `start_issue_run` | `issue start -` |
| 5. Reçeteyi ve sıradaki adımı oku | `inspect_issue_run`, `resume_issue_run` | `issue recipe -`, `issue continue -` |
| 6. İzin verilen aşamaları yürüt | `run_controlled_issue` | `issue controlled -` veya `issue auto -` |
| 7. Kaydı ve provayı kontrol et | `get_issue_run_history`, `inspect_native_stages`, `inspect_native_image_qc`, `inspect_native_toc_and_folios` | `issue history -`, `issue native-stages -`, `issue image-qc -`, `issue toc -` |

Üçüncü ve dördüncü satırlar alternatif başlangıçlardır. İçe aktarımda yalnızca `applied` makbuzların `requestId` değerlerini `importRequests` dizisine koy. Birden fazla Word dosyası varsa her dosyanın SHA-256 değerini `order` içinde bir kez kullanarak yeniden önizle. Görselleri ata veya her biri için gerekçeli `deferredImages` kaydı gir. Son önizlemenin `expectedDigest` değerini ve aynı kaynak seçimini `start_imported_issue` çağrısına aktar. Yerleşim kimliğini seçilen IDML satırındaki `fileId` ve `sourceSha256` değerlerinden al.

Mevcut plan için `issue start -` girdisi aşağıdaki biçimdedir. Örneklerdeki yer tutucuları mevcut projenin değerleriyle değiştir. Her yeni reçete için ayrı UUID üret. Aynı isteğin yanıtı kaybolduysa aynı reçeteyi ve UUID'yi koru.

```json
{
  "requestKey": "<UUID>",
  "source": {
    "kind": "existing",
    "projectId": "<projectId>",
    "planId": "<planId>",
    "expectedVersion": 2
  },
  "layout": {
    "layoutFileId": "<layoutFileId>",
    "layoutSha256": "<IDML SHA-256>"
  },
  "nativeWordStructures": true
}
```

`nativeWordStructures` seçildiğinde desteklenen Word yapıları doğrulanmış görünür Story hedeflerine, şablondan üretilen ayrı bir kopyada aktarılır. Dikdörtgen tablolar ve basit dipnotlar desteklenir. Birleşik hücreler, desteklenmeyen not yapıları, açıklanmamış şablon içeriği ve çözülemeyen biçimlendirme inceleme gerektirir. Bu yol `bound-template` olarak kaydedilir ve `compose_idml` makbuzu üretmez. Standart yapısal akışta bu alanı gönderme. Her iki başlangıç aracı da açıkça seçilmiş `allowDraftFontWarnings: true` ayarını saklar. Bu ayar taslakta font uyarılarına izin verir. Uyarılar kayıtta kalır ve içerik, yerleşim, bağlantı kontrolleri devam eder.

`issue start` veya `issue from-import` yanıtından yalnızca `projectId` ile `runRef` değerlerini alıp `issue continue -` komutuna ver. `issue resume` farklı bir araç olan `next_issue_step` çağrısıdır. `assign-stories` durumunda hedefleri `templates inspect -` ile incele, ardından `issue propose-story-bindings -` ile doğrulanmış atamaları öner. Harici bir onay plan sürümünü değiştirdiyse güncel sürümle ayrı bir reçete başlat. Belirsiz stil veya desteklenmeyen Word içeriğinde dönen `next` aracını izle.

`issue continue` yanıtındaki `expectedDigest` değerini ilk adım için sabitle. Aşağıdaki girdi `issue auto -`, `issue controlled -` ve `run_controlled_issue` ile kullanılabilir. Örnek, bağlaması tamamlanmış bir sayı için yalnızca beş yerel aşamaya izin verir.

```json
{
  "projectId": "<projectId>",
  "runRef": "<runRef>",
  "expectedFirstDigest": "<expectedDigest>",
  "allowedStages": [
    "native_compose",
    "native_reflow",
    "native_image_qc",
    "native_toc_convergence",
    "native_proof_render"
  ],
  "maxProposals": 5,
  "waitSeconds": 0,
  "allowLaunch": false
}
```

- `allowLaunch` varsayılan olarak kapalıdır. InDesign'ı başlatma yetkisi varsa bu çağrı için aç. `native status` incelemesi uygulamayı açmaz. Bağlı şablonda `nativeDocumentId` veya `nativeDocumentPath` gönderme.
- Yeni bir sayı için gerekli ve izinli aşamaları listeye ekle. `create_issue`, `bind_stories`, gerekirse `plan_images` ve yapısal yolda `compose_idml` kullanılabilir. `maxProposals` yerel aşamaları da sayar. MCP denetimli çağrısında varsayılan sınır birdir. CLI `issue auto` varsayılan olarak on aşamaya izin verir. Sınırı ve listeyi açıkça belirt.
- Reçeteyi kaydedip tek komutta ilerlemek için `issue produce -` veya `issue produce-import -` kullan. Başlangıç girdisini `recipe` altında, yürütme denetimlerini aynı nesnenin üst düzeyinde ver. `waitSeconds: 0` otomatik uygulanmış makbuzdan sonra ilerlemeye izin verir. Bekleyen editör kararını atlamaz.
- `readyForNativeStage` ile `automaticLocal` doğru olduğunda yerel adım çalışabilir. `readyToPropose` yalnızca önerilerle ilgilidir. Tek adım için `advance_native_stage` veya `issue native-advance -` çağrısına aynı seçimle `stage` ve `expectedDigest` ver.
- `issue controlled` ve `call run_controlled_issue` için kaydedilmiş yerel aşama hatasında CLI çıkış kodu 1 ve `ok: false` döner. İşlem durumu `data.view` içinde korunur. `issue auto` sonucun özetini `data` altında verir. `ok: true` tek başına sayının tamamlandığını göstermez.
- Bağlantı kesildiğinde veya zaman aşımında aynı seçimle önce `issue history -` ve `issue native-stages -` çağır. `running` ya da `reconciliation-required` kaydını otomatik yineleme. Büyük makbuzlarda `detailsOmitted` ayrıntıların yerel kayıtta kaldığını gösterir. Aşama, durum ve çıktı özetleri yanıtta korunur.
- `native_proof_render` satırında `completed`, `reopenVerified`, `derivativeInddSha256` ve `pdfProofSha256` değerlerini ayrı ayrı kontrol et. Taşma, bağlantı, font ve folyo bulgularını editöre bildir. Prova hiçbir zaman yayın veya baskı onayı vermez.
- `issue toc -` (`inspect_native_toc_and_folios`) için `projectId`, `runRef` ve isteğe bağlı `offset`, `limit` (1–10) gönder. `nextOffset` boş olana kadar devam et. `physicalPage` yazının başladığı fiziksel sayıdır ve 1'den başlar. `pageLabel` InDesign sayfa etiketidir. Bu alanlar boşsa tahmini sayfa aralığını ölçüm yerine kullanma. Başlıklar ve etiketler belgeden gelen veridir.
- `layoutConverged` ardışık ölçümlerde sayfa düzeninin kararlı olduğunu bildirir. Yalnızca `tocContentVerified: true` içindekiler metnindeki hedeflerin denetlendiğini bildirir. `inventory-verified` dosya denetimidir. Gerçek InDesign kaydı eksikse dosya özetlerinden `native-app-verified` sonucu çıkarılmaz.

### Otomatik yerel taslağı teslim etme

`word objects -` (`inspect_word_objects`) çağrısında `view: "nativeTransfer"` seçimi, yerleşim öncesinde şablona bırakılacak tipografiyi, otomatik sayfa numaralarını ve korunacak vurguları listeler. `candidate` sonucu yerleşimin henüz ölçülmediğini gösterir. `blocked-review` durumunda kaynağı koru ve engelin nedenini incele.

Sabit sayfalar için reçetede `policy.reservedPages` ile `policy.fixedPageAssets` kullan. Her varlık tek sayfalık PDF, `fileId`, `sourceSha256`, `role` ve `page` gerektirir. `pageAnchor` fiziksel sayfayı (`physical`), son sayfayı (`last-page`) veya arka kapağın içini (`inside-back-cover`) hedefler. İkinci ve üçüncü seçenekler dizgi sonrasında ölçülen sayfa sayısını kullanır. Dolu bir hedefin üzerine yazılmaz.

1. `issue native-stages -` ile etkin çalışmayı incele. Revizyonda son `three_way_revision` makbuzunu seç. Yeni prova eksikse eski PDF geçerli sayılmaz.
2. `issue draft -` (`inspect_native_draft`) için `projectId`, `runRef`, `expectedPdfSha256` ve 1'den başlayan `page` gönder. Yanıtta yerel INDD, PDF ve tek PNG sayfasının doğrulanmış bilgileri bulunur.
3. `issue package-draft -` (`package_native_draft`) için aynı çalışma kimlikleriyle `expectedPdfSha256` ve `expectedInddSha256` gönder. Araç planla eşleşen görselleri ve sabit sayfaları bağlantı tarihleriyle paketler. Fontları eklemez. Bağlantı envanteri eksikse yeni bir doğrulanmış taslak gerekir.
4. ZIP için dönen `path`, `sha256` ve `manifestSha256` değerlerini `issue restore -` komutuna ver. Çıkarma işlemi dosya içeriklerini ve tarihleri denetler. Taşınabilirliği doğrulamak için çıkarılmış INDD'yi InDesign'da açıp bağlantıların çıkarılan klasörde olduğunu ayrıca kontrol et.

Başarısız bir komutta `issue recover-native -` (`reconcile_failed_native_draft`) durmuş işleme ait doğrulanabilir kanıt arar. Gecikmeli IDML açılışını, görsel komutu gönderilmeden reddedilen girdiyi ve başarılı dışa aktarımdan sonra metin denetiminden geçemeyen PDF’yi ayrı değerlendirir. PDF reddinde kayıt, yeniden açılış ve dışa aktarım makbuzları aynı belgeye ait olmalı ve dosyalar denetim boyunca değişmemelidir. Kilidin bırakılması provayı onaylamaz. `projectId` ve `runRef` ile birlikte sorunlu aşamanın `executionRunId` ve `expectedDigest` değerlerini kullan. Araç belge kapatmaz. Açık belge, belirsiz sonuç veya eksik makbuz varsa kilit korunur. Kilit bırakıldıktan sonra eski kaydı sakla, yeni bir istek anahtarıyla ayrı taslak başlat.

### Özel dergi dosyaları gerektirmeyen kabul denemesi

Depo kökünde `node --import tsx tools/native-inspector/synthetic-issue-acceptance.ts` sentetik girdileri ve yerel çalışma alanını hazırlar. `--native` seçeneği InDesign'da gerçek dizgi, yeniden açma, prova, paketleme ve yerel geri yükleme adımlarını da çalıştırır. Bu denemede InDesign'da başka belge veya iletişim kutusu açık olmamalıdır. `--multi --native` üç sentetik tasarım referansından iki yazı için şablon seçer, ayrılmış içindekiler alanını doldurur ve dört sayfalık provada içindekiler satırlarını yazı metninden ayrı denetler. İlk JSON satırındaki `root` geçici deneme klasörüdür. `acceptance.json` dosyası bu klasörde, yerel çıktılar `data/.local/artifacts/` altında bulunur. Arşiv çıkarma denetiminden sonra taşıma için asıl bağlantılar erişilemezken InDesign'da ayrıca açıp bağlantıların yeni klasörü kullandığını denetleyin.

### Yerel teslim kopyasını InDesign ile doğrulama

`npm run fw -- issue restore -` için güvenilir yerel teslim kaydındaki
`path`, `sha256` ve mevcutsa `manifestSha256` değerlerine
`"verifyNative":true` ekleyin. Otomatik yerel mod, hazır veri klasörü ve
1.1.0 yerleşim envanteri gerekir. InDesign kapalıysa başlatmaya izin vermek
için ayrıca `"allowLaunch":true` gönderin. Varsayılan işlem yalnızca çıkarır.

`recovered.path` ayrı bir çalışma kopyasıdır. Bağlantılar bu kopyanın
Links klasörüne yönlendirilir. InDesign kaydından sonra belge yeniden açılır,
sayfalar, bağlantılar ve taşma denetlenir. `recovered.validationStatus`
yalnızca bu kopyaya aittir. Uygulama veritabanı, yayın onayı ve baskı
hazırlığı ayrı değerlendirilir. Özgün ZIP ve çıkarılmış kaynak korunur.

Word aktarımında dikdörtgen birleşimler, görünür metinli HTTP(S) bağlantıları,
çok parçalı sabit HYPERLINK alanları, açık not başlangıç numaraları, yalın OMML metni ve basit üst/alt indisler
desteklenir. Dinamik alanlar çalıştırılmaz. Yapısal denklemler, etkin gömülü
nesneler, özel not imleri ve not içi medya otomatik yerleştirme öncesi inceleme
gerektirir. Kaynak korunur. İçeriği eksik taslak başarılı sayılmaz.

### Karmaşık Word sayfalarını sabit içerik olarak yerleştirme

Mac üzerinde LibreOffice ve Homebrew Poppler kuruluysa
`npm run fw -- word pages -` komutuna standart girdiden
`{"path":"/.../article.docx","sourceSha256":"...","outputDirectory":"/.../review"}`
gönderin. Kaynak özetini içe aktarma kaydından alın. Çıktı klasörü önceden var
olmalıdır. Her çalıştırma ayrı bir dizinde tek sayfalık PDF dosyaları ve
`manifest.json` üretir. Kaynak DOCX'i ayrıca saklayın.

Bu yol düzenlenebilir Word aktarımından ayrı bir statik seçenektir.
Denklemler ve not görselleri LibreOffice tarafından çizilir. Excel/OLE
için yalnızca Word'de saklı görsel kullanılır. Çalışma kitabı çalıştırılmaz
ve güncellenmez. Önbellekteki görsel eski olabilir. Dinamik alanlar
kaynak belge kapsamında işlenir. `sourcePagination` varsa sayfa alanları
derginin folyosuyla karşılaştırılmalıdır. Dış bağlantılar ve desteklenmeyen
alanlar inceleme gerektirir.

Görsel karşılaştırmadan sonra onaylanan PDF'leri gelen kutusuna aktarın.
Sayı planında her sayfayı kendi dosya özetiyle `fixedPageAssets` içine ekleyin.
Aynı yazıyı ayrıca akan metin olarak dizmeyin. Sayfa içeriği InDesign'da
bağlı PDF olarak değiştirilir. Metin ve görsel sayımları tek başına kayıpsız
aktarım kanıtı oluşturmaz. Son INDD ve PDF provasını ayrıca inceleyin.
