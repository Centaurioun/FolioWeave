import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// The native host in these contract tests emits a synthetic two-page PDF.
const plainArticle = [
  'İstanbul kıyısında yeni eşikler',
  'Kıyı belleği, boşluk ve gündelik yaşam üzerine özgün sentetik bir metin.',
  'İkinci paragraf: taş, su ve kent arasında kurulan ilişki.',
];

export async function createPopplerFixture(
  root: string,
  paragraphs: readonly string[] = plainArticle,
): Promise<readonly string[]> {
  const bin = join(root, 'poppler-fixture');
  await mkdir(bin);
  const scripts = {
    pdfinfo: 'if [ "$1" = "-" ]; then /bin/cat >/dev/null; else /usr/bin/grep -aq "^xref$" "$1" || exit 1; fi\nprintf "Pages: 2\\n"',
    pdftotext: [
      'page=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "-f" ]; then page="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'if [ -n "$page" ] && [ -f "$0.$page.txt" ]; then /bin/cat "$0.$page.txt"; else /bin/cat "$0.txt"; fi',
    ].join('\n'),
    pdffonts: [
      'file="$0.input"',
      '/bin/cat > "$file"',
      'printf "name type encoding emb sub uni object ID\\n---- ---- ---- ---- ---- ---- ----\\n"',
      'if /usr/bin/grep -aq /BaseFont "$file"; then printf "Helvetica Type1 WinAnsi no no no 7 0\\n"; fi',
      '/bin/rm "$file"',
    ].join('\n'),
    pdftoppm: '/bin/cat > /dev/null\n/bin/cat "$0.png"',
  };
  await Promise.all(Object.entries(scripts).map(([name, script]) =>
    writeFile(join(bin,name), '#!/bin/sh\n' + script + '\n', {mode:0o700})));
  await writeFile(join(bin, 'pdftotext.1.txt'), paragraphs.join('\n') + '\f');
  await writeFile(join(bin, 'pdftotext.2.txt'), 'Proof page two\f');
  await writeFile(join(bin, 'pdftotext.txt'), paragraphs.join('\n') + '\fProof page two\f');
  await writeFile(join(bin,'pdftoppm.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64'));
  return [bin];
}
