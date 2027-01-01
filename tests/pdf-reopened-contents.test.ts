import assert from 'node:assert/strict';
import test from 'node:test';
import { separateContentsRows } from '../packages/native-bridge/src/r05/pdf-contents.ts';
import { verifyOrderedPdfTextCoverage } from '../packages/native-bridge/src/r05/pdf-text-coverage.ts';

const contents = { pageIndex: 2, rows: ['Kutu başlığı\t1', 'Kıyı boyunca\t2'] };
const body = ['Kutu başlığı', 'Kıyı boyunca'];
const block = 'Kutu başlığı\n\n1\n\nKıyı boyunca\n2';
const inspect = (pages: string[]) => verifyOrderedPdfTextCoverage({
  pagesText: separateContentsRows(pages, contents), expectedTextParagraphs: body, rejectUnexpectedText: false,
}, [['Kutu']]);

test('the verified contents block is distinct from an identically named Word text box', () => {
  const pages = ['Kutu\nKutu başlığı', body[1]!, 'İçindekiler\n' + block + '\n3'];
  inspect(pages);
  assert.equal(separateContentsRows(pages, contents)[2]!.trim().replace(/\s+/g, ' '), 'İçindekiler 3');
  assert(pages[2]!.includes(block));
  assert.throws(() => inspect([...body, block]));
  assert.throws(() => inspect(['Kutu\nKutu başlığı', body[1]!, block + '\nKutu']));
  assert.throws(() => inspect(['Kutu', body[1]!, block]));
});

test('a shifted, duplicated or stale contents block never supplies missing manuscript evidence', () => {
  for (const page of [block + '\n' + block, block.replace('1', '4'), '', 'Kutu başlığı\n1']) {
    assert.throws(() => separateContentsRows([...body, page, block], contents), /contents block/);
  }
});
