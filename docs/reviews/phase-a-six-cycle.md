# Faz A — Altı Döngülü İteratif İnceleme Raporu (Six-Cycle Review)

Tarih: 2026-10-23
Kapsam: Faz A (IDML Yapısal Denetçi, DOCX Ayrıştırıcı, Sürüm Kontrollü Sayı Planlayıcı ve Editoryal Çalışma Alanı)

## Döngü 1: Amaç (Intent)
- **Soru:** Bu uygulama tasarımcının iş yükünü gerçekten azaltacak yapısal temeli kuruyor mu, yoksa yalnızca ekran mı ekliyor?
- **Değerlendirme:** Uygulama sahte pazarlama kartları yerine doğrudan `.idml` içindeki `Story` / `TextFrame` ilişkilerini, yetim öykü tuzaklarını (`Self="uc29"`), `.docx` blok sırasını ve sayı içindekiler akışını denetlenebilir hale getirir.

## Döngü 2: Veri Sadakati (Data Fidelity)
- **Soru:** Kaynak baytlar, içerik sırası, stil kimlikleri ve SHA-256 parmak izleri korunuyor mu?
- **Değerlendirme:** `ingestBuffer` her yüklenen dosyanın ham baytlarını ve SHA-256 özetini değiştirilemez biçimde saklar. IDML stil kimlikleri (`ParagraphStyle/Baslik_Ana` vb.) yeniden numaralandırılmaz. DOCX blokları `preserveOrder: true` ile tam sırasıyla (`block-1`..`block-N`) çıkarılır; hiçbir metin sessizce silinmez veya yeniden yazılmaz.

## Döngü 3: Mimari (Architecture)
- **Soru:** Ayrıştırma, yapay zekâ, planlama ve render katmanları birbirinden bağımsız ve test edilebilir mi?
- **Değerlendirme:** `packages/contracts`, `packages/idml-core`, `packages/docx-core`, `packages/issue-planner`, `packages/renderer-contracts` ve `packages/ai-provider` net sınırlarla ayrılmıştır. `tests/core.test.ts` tarayıcıya veya Gemini anahtarına ihtiyaç duymadan tüm çekirdek iş mantığını doğrular.

## Döngü 4: Görsel Kalite ve Dürüst Etiketleme (Visual Quality & Truthfulness)
- **Soru:** Önizlemeler gerçek kaynak prova mı yoksa açıkça yaklaşık şema olarak mı etiketlendi?
- **Değerlendirme:** Kullanıcı PDF yüklediğinde **Kaynak PDF Provası (Source Proof)** olarak gösterilir; IDML seçildiğinde ise koordinatlardan çizilen interaktif SVG şeması açıkça **Yaklaşık Yapısal IDML Önizlemesi (InDesign Render Değildir)** uyarısıyla sunulur.

## Döngü 5: Güvenlik ve Birlikte Çalışabilirlik (Security & Interoperability)
- **Soru:** Arşiv ve model çağrıları sınırlandırılmış mı? Gelecekte MCP servisleri aynı katmanı güvenle kullanabilir mi?
- **Değerlendirme:** Zip-Slip (`..`), aşırı sıkıştırma oranı, boyut sınırları ve XML `<!DOCTYPE` / `<!ENTITY` (XXE) saldırıları `inspectIdmlBuffer` ve `parseDocxBuffer` içinde reddedilir. Gemini çağrıları yalnızca sunucu tarafında (`@google/genai`) ve kullanıcı isteğiyle (opt-in) çalışır.

## Döngü 6: Kanıt ve Yalınlık (Evidence & Simplicity)
- **Soru:** Uygulama çalışan otomatik testlerle kanıtlandı mı?
- **Değerlendirme:** Bölüm 12'deki 12 doğrulama kriterini kapsayan `tests/core.test.ts` paketi `tsx --test` ile çalıştırılmış ve tamamı başarılı olmuştur.
