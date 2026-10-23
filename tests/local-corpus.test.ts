import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';

/**
 * Phase A.5 Task 5 — Local-Only Private Corpus Verification Harness
 *
 * Developers and designers can drop real historical magazine `.idml` and `.docx` files into:
 *   tests/fixtures/local-private/
 * (which is gitignored so private unpublished manuscripts and commercial magazine archives
 * are NEVER committed to Git or exposed in CI logs).
 *
 * When files are present in that directory, this test exercises `inspectIdmlBuffer` and
 * `parseDocxBuffer` against them and verifies structural invariants without printing
 * private editorial text to stdout.
 */
const LOCAL_PRIVATE_DIR = path.resolve(process.cwd(), 'tests/fixtures/local-private');

test('Local private archival corpus harness (runs on gitignored tests/fixtures/local-private/* when present)', async (t) => {
  if (!fs.existsSync(LOCAL_PRIVATE_DIR)) {
    t.diagnostic(
      'tests/fixtures/local-private/ dizini bulunamadı (gitignored). Yerel gerçek dergi testi atlandı; yalnızca sentetik regresyon fikstürleri çalıştırıldı.'
    );
    return;
  }

  const entries = fs
    .readdirSync(LOCAL_PRIVATE_DIR)
    .filter((name) => !name.startsWith('.') && (name.endsWith('.idml') || name.endsWith('.docx')));

  if (entries.length === 0) {
    t.diagnostic(
      'tests/fixtures/local-private/ içinde .idml veya .docx dosyası yok. Gerçek arşiv doğrulaması için dosyaları bu dizine kopyalayıp `npm test` komutunu çalıştırabilirsiniz.'
    );
    return;
  }

  for (const fileName of entries) {
    const fullPath = path.join(LOCAL_PRIVATE_DIR, fileName);
    const buffer = fs.readFileSync(fullPath);

    if (fileName.toLowerCase().endsWith('.idml')) {
      const report = await inspectIdmlBuffer(buffer, {
        fileId: `local-${fileName}`,
        fileName,
        isSampleData: false,
      });
      assert.equal(report.isSampleData, false);
      assert.ok(report.counts.storiesTotal >= 0);
      assert.ok(report.sha256.length === 64);
      t.diagnostic(
        `[LOCAL IDML OK] ${fileName}: ${report.counts.spreads} spreads, ${report.counts.storiesActive} active stories, ${report.counts.storiesMasterOnly} master stories, ${report.counts.storiesOrphan} orphan stories, ${report.findings.length} findings.`
      );
    } else if (fileName.toLowerCase().endsWith('.docx')) {
      const article = await parseDocxBuffer(buffer, {
        articleId: `local-art-${fileName}`,
        sourceFileId: `local-file-${fileName}`,
        fileName,
        isSampleData: false,
      });
      assert.equal(article.isSampleData, false);
      assert.ok(article.segments.length > 0);
      assert.ok(article.sourceSha256.length === 64);
      t.diagnostic(
        `[LOCAL DOCX OK] ${fileName}: ${article.segments.length} blocks, ${article.lossAccounting.totalWordsExtracted} words, ${article.lossAccounting.footnotesDetected} footnotes, ${article.lossAccounting.tablesDetected} tables.`
      );
    }
  }
});
