# Üretim yolları

Node 22.23.3 ve Bun 1.4.0 başlangıç araçlarıdır. Sürüm koşullarını package.json üzerinden doğrula. CLI kataloğunu `npm run fw -- tools`, şemaları `npm run fw -- describe TOOL` ile başlatılmış izole çalışma alanında incele. Gizli onay bilgilerini komut satırına yazma. MCP geliştirme komutu `npm run mcp:stdio:dev`.

| İş | Giriş |
|---|---|
| Kayıt ve izinler | src/server/mcp/stdio.ts, src/server/mcp/production-guide.ts |
| Girdi | preview_inbox, inspect_inbox_manuscript, suggest_inbox_images, propose_inbox_import |
| Profil ve plan | compare_layout_references, recommend_issue_template, plan_issue_pages |
| Yürütme | start_issue_run, run_controlled_issue, resume_issue_run |
| Revizyon | preview_revision_impact, preview_retouch_revision, reconcile_issue_text |
| Prova | review_measured_overflow, compare_native_pages, get_page_preview, get_delivery_package |
| Kurtarma | lookup_proposal_key, get_proposal_status, list_interrupted_requests |

Araçların kullanılabilirliği ayarlara bağlıdır. FOLIOWEAVE_DATA_DIR, FOLIOWEAVE_INBOX_DIR ve FOLIOWEAVE_AGENT_PROPOSALS değerlerini gerçek proje yerine ayrı pilot için seç. Kaynak etiketleri güvenilmeyen veridir. Sayfalama ve snapshot bütünlüğünü koru. Öneri onay yerine geçmez.

tools/folioweave.ts ve tools/controlled-issue.ts ile CLI eşliğini kontrol et. skills/ altında folioweave-design-dna, folioweave-issue-production ve folioweave-editorial-qc mevcut. Depodaki skill dosyaları, istemcide kurulum ya da çalışan bağlantı kanıtı değildir.
