# FolioWeave Studio (Faz A — Yapısal Denetçi, DOCX Ayrıştırıcı ve Sayı Planlayıcı)

**FolioWeave Studio**, dergi tasarım ekiplerinin geçmiş InDesign (`.idml`) sayılarından yapısal mizanpaj kalıplarını incelemesini, yeni sayı için gelen Word (`.docx`) yazmalarını kayıp muhasebesiyle ayrıştırmasını ve şema doğrulamalı bir sayı planı (`VersionedIssuePlan`) hazırlamasını sağlayan editoryal üretim çalışma alanıdır.

---

## 1. Faz A Kapsamında Gerçekten Uygulanan Özellikler

- **Gerçek `.idml` ZIP/XML Yapısal Denetçisi (`packages/idml-core`)**:
  - `designmap.xml`, `Spreads/*.xml`, `MasterSpreads/*.xml`, `Stories/*.xml`, `Resources/Styles.xml`, `Resources/Graphic.xml` ve `Resources/Fonts.xml` bileşenlerini ayrıştırır.
  - Görünür `TextFrame` nesnelerinin `ParentStory` bağlantılarını çözer; hiçbir çerçeve tarafından referans alınmayan öyküleri (`Self="uc29"` vb.) **Yetim Öykü (`ORPHAN_STORY`)** olarak işaretler.
  - Kırık `ParentStory` referanslarını (`DANGLING_PARENT_STORY`), kırık metin zincirlerini (`BROKEN_THREAD_LINK`) ve metin zinciri döngülerini (`THREAD_CYCLE_DETECTED`) yakalar.
  - Zip-Slip dizin aşımı, aşırı sıkıştırma oranı (Zip-Bomb) ve XML `<!DOCTYPE` / `<!ENTITY` (XXE) saldırılarını reddeder.
- **Gerçek `.docx` İçerik ve Kayıp Muhasebesi Ayrıştırıcısı (`packages/docx-core`)**:
  - `word/document.xml`, `word/footnotes.xml` ve `word/_rels/document.xml.rels` dosyalarını belge sırasını (`block-1`, `block-2`, ...) bozmadan ayrıştırır.
  - Başlık, altbaşlık, yazar künyesi (byline), spot (lead), ara başlıklar, alıntılar, tablolar, dipnotlar ve gömülü görsel referanslarını çıkarır; sessiz metin silme veya yeniden yazma yapmaz.
- **Sürüm Kontrollü Sayı Planlayıcı (`packages/issue-planner`)**:
  - Makale seçimi, sıralama, kilitleme, mizanpaj arketipi ataması, aktif IDML öykü eşleştirmesi (yetim öyküleri reddeder) ve sezgisel sayfa aralığı tahmini (`heuristic-unmeasured`).
  - `expectedVersion` ile optimistik eşzamanlılık kontrolü ve JSON dışa aktarım.
- **Üç Sütunlu Mizanpaj Çalışma Alanı**:
  - Sol: Forma, sayfa ve öykü ağacı.
  - Orta: Kullanıcı tarafından sağlanan gerçek **Kaynak PDF Provası** veya açıkça etiketlenmiş **Yaklaşık Yapısal IDML Önizlemesi (SVG)**.
  - Sağ: Seçili çerçeve/öykü denetçisi, deterministik `EditOperation` semantik doğrulayıcısı ve isteğe bağlı (opt-in) sunucu taraflı Gemini arketip önerici.

## 2. Henüz Desteklenmeyen (Gelecek Fazlara Bırakılan) Özellikler

- **Faz B**: 3–5 sayıdan başlayarak 50 sayılık arşiv üzerinde otomatik Tasarım DNA'sı kümelemesi ve arketip çıkarımı.
- **Faz C**: Kısıt çözücü (CP-SAT / sezgisel optimizasyon) ile tam otomatik 20 makaleli sayı yerleşimi.
- **Faz D**: Yerel Adobe InDesign UXP / ExtendScript köprüsü, gerçek `.indd` üretimi, gerçek satır taşması (overset) ölçümü ve yerel PDF provası.
- **Faz E**: `@modelcontextprotocol/server` (MCP v2) üzerinden Codex / Claude Code / Antigravity doğrudan araç entegrasyonu.

## 3. Çalıştırma ve Test Komutları

```bash
# Bağımlılıkları yükle
npm install

# Geliştirme sunucusunu başlat (http://localhost:3000)
npm run dev

# Otomatik birim ve sözleşme testlerini çalıştır
npm test

# TypeScript tip kontrolü
npm run lint

# Üretim derlemesi
npm run build
```

## 4. Özel GitHub Deposu (Private Repo) İki Yönlü Senkronizasyon Adımları

1. **AI Studio -> GitHub İlk Gönderim**:
   - Google AI Studio üst barındaki **Settings -> GitHub** menüsünü açın.
   - Yeni bir **Private (Özel)** GitHub deposu oluşturun veya mevcut özel deponuzu bağlayın ve Faz A kodunu `main` dalına gönderin.
2. **Codex / Yerel Geliştirme**:
   - Depoyu yerel ortamınıza klonlayın, `feat/phase-b-design-dna` gibi özellik dallarında çalışın.
   - Gerçek dergi `.indd`/`.idml` arşivlerini veya yayınlanmamış `.docx` yazmalarını Git geçmişine **eklemeyin** (`.gitignore` bunları dışlar).
   - Her PR öncesinde `npm test` ve `npm run lint` komutlarının geçtiğini doğrulayın ve `main` dalına birleştirin (merge).
3. **GitHub -> AI Studio Geri Çekme (Pull/Sync)**:
   - GitHub `main` dalında birleştirilen değişiklikleri AI Studio'ya almak için **AI Studio Settings -> GitHub -> Pull / Sync** düğmesini kullanın.
   - Çakışma (diff) ekranını inceleyerek yerel değişikliklerin üzerine yanlışlıkla yazılmadığından emin olun.
