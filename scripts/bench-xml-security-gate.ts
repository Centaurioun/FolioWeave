import { performance } from 'node:perf_hooks';
import JSZip from 'jszip';
import {
  decodeAndValidateXmlBuffer,
  inspectIdmlBuffer,
  validateXmlSecurity,
} from '../packages/idml-core/src/index.ts';
import { xmlSecurityGateHooks } from '../packages/idml-core/src/xml-security-gate.ts';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

function legacyForOfValidateXml10Characters(text: string): void {
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    const allowed =
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    if (!allowed) {
      throw new Error(`Illegal XML 1.0 code point U+${codePoint.toString(16).toUpperCase()}`);
    }
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function buildSyntheticStories(storyCount: number): { buffers: Buffer[]; strings: string[]; totalUtf8Bytes: number } {
  const paragraph =
    'İstanbul ve İzmir kültür sanat seçkisi: ŞĞÜÖÇİı karakterleri, ölçü birimleri (12,5 mm), tırnak &amp; geçişler 😀 𝒜. ';
  const repeatedBody = paragraph.repeat(310); // ~40.5 KiB UTF-8 per story -> 400 stories ~= 16.2 MiB
  const buffers: Buffer[] = [];
  const strings: string[] = [];
  let totalUtf8Bytes = 0;

  for (let i = 0; i < storyCount; i += 1) {
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">` +
      `<Story Self="uStory_${i}" AppliedTOCStyle="n" TrackChanges="false">` +
      `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body">` +
      `<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">` +
      `<Content>${repeatedBody}</Content><Br/>` +
      `</CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`;
    const buf = Buffer.from(xml, 'utf8');
    buffers.push(buf);
    strings.push(xml);
    totalUtf8Bytes += buf.byteLength;
  }

  return { buffers, strings, totalUtf8Bytes };
}

async function buildLargeMultiPartDocx(): Promise<Buffer> {
  const baseDocx = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(baseDocx);
  const extraParagraph =
    '<w:p><w:r><w:t>İstanbul, Ankara ve İzmir dosya metni — ŞĞÜÖÇİı &amp; &quot;özel&quot; karakterler 😀 𝒜.</w:t></w:r></w:p>';
  const headerXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    extraParagraph.repeat(40) +
    '</w:hdr>';
  const footerXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    extraParagraph.repeat(40) +
    '</w:ftr>';
  zip.file('word/header1.xml', headerXml);
  zip.file('word/footer1.xml', footerXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function measureMedianMs(warmupRuns: number, measuredRuns: number, fn: () => Promise<void> | void): Promise<number> {
  for (let i = 0; i < warmupRuns; i += 1) {
    await fn();
  }
  const samples: number[] = [];
  for (let i = 0; i < measuredRuns; i += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

async function main(): Promise<void> {
  const storyCount = 400;
  const { buffers, strings, totalUtf8Bytes } = buildSyntheticStories(storyCount);
  const totalMiB = (totalUtf8Bytes / (1024 * 1024)).toFixed(2);

  // 1. Compare legacy 4x for-of character validation vs current 1x charCodeAt validation
  const legacy4xMs = await measureMedianMs(1, 5, () => {
    for (let pass = 0; pass < 4; pass += 1) {
      for (let i = 0; i < strings.length; i += 1) {
        legacyForOfValidateXml10Characters(strings[i]!);
      }
    }
  });

  const singlePassCharCodeMs = await measureMedianMs(1, 5, () => {
    for (let i = 0; i < strings.length; i += 1) {
      validateXmlSecurity(strings[i]!, `Stories/Story_${i}.xml`);
    }
  });

  const singlePassBufferDecodeAndValidateMs = await measureMedianMs(1, 5, () => {
    for (let i = 0; i < buffers.length; i += 1) {
      decodeAndValidateXmlBuffer(buffers[i]!, `Stories/Story_${i}.xml`);
    }
  });

  const speedup = legacy4xMs / singlePassCharCodeMs;

  // 2. Wired IDML & DOCX ingestion single-pass telemetry + latency
  const idmlBuffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBuffer = await buildLargeMultiPartDocx();

  const countSinglePass = async (label: string, fn: () => Promise<unknown>) => {
    let decodes = 0;
    let charScans = 0;
    let structureScans = 0;
    let parserCreations = 0;
    xmlSecurityGateHooks.observer = {
      onBufferDecode: () => {
        decodes += 1;
      },
      onCharScan: () => {
        charScans += 1;
      },
      onStructureScan: () => {
        structureScans += 1;
      },
      onParserCreate: () => {
        parserCreations += 1;
      },
    };
    try {
      await fn();
    } finally {
      xmlSecurityGateHooks.observer = null;
    }
    const medianMs = await measureMedianMs(2, 7, async () => {
      await fn();
    });
    return { label, decodes, charScans, structureScans, parserCreations, medianMs };
  };

  const wiredResults = [
    await countSinglePass('inspectIdmlBuffer', () =>
      inspectIdmlBuffer(idmlBuffer, { fileId: 'bench-idml', fileName: 'bench.idml' }),
    ),
    await countSinglePass('parseDocxBuffer', () =>
      parseDocxBuffer(docxBuffer, { articleId: 'bench-art', sourceFileId: 'bench-docx', fileName: 'bench.docx' }),
    ),
    await countSinglePass('buildDocxContentLedger', () =>
      buildDocxContentLedger(docxBuffer, { articleId: 'bench-art', sourceFileId: 'bench-docx', fileName: 'bench.docx' }),
    ),
    await countSinglePass('compileDocxFidelity', () =>
      compileDocxFidelity(docxBuffer, { articleId: 'bench-art', sourceFileId: 'bench-docx', fileName: 'bench.docx' }),
    ),
  ];

  console.log(
    JSON.stringify(
      {
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        syntheticStoryCorpus: {
          storyCount,
          totalUtf8Bytes,
          totalMiB: Number(totalMiB),
          legacy4xForOfMedianMs: Number(legacy4xMs.toFixed(2)),
          singlePassValidateXmlSecurityMedianMs: Number(singlePassCharCodeMs.toFixed(2)),
          singlePassDecodeAndValidateBufferMedianMs: Number(singlePassBufferDecodeAndValidateMs.toFixed(2)),
          speedupVsLegacy4xForOf: Number(speedup.toFixed(2)),
        },
        wiredEntrypoints: wiredResults.map((r) => ({
          ...r,
          medianMs: Number(r.medianMs.toFixed(2)),
        })),
      },
      null,
      2,
    ),
  );
}

await main();
