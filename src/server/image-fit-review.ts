import {printDimensions} from './print-images.ts';
import { estimateFrameFit } from '../../packages/contracts/src/image-fit.ts';
import type { IdmlImageFrameRecord } from '../../packages/contracts/src/index.ts';

// Header estimates only. Defer orientation-bearing files to a decoder.
function dimensions(bytes: Buffer) {
  if (bytes.length >= 33 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    for (let i = 33, count = 0; i + 12 <= bytes.length && count < 4096; count++) {
      const length = bytes.readUInt32BE(i);
      if (i + length + 12 > bytes.length) return null;
      const type = bytes.toString('ascii', i + 4, i + 8);
      if (type === 'eXIf' || type === 'acTL') return null;
      if (type === 'IEND') return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      i += length + 12;
    }
  }
  if (bytes.length < 10 || bytes.readUInt16BE(0) !== 0xffd8) return printDimensions(bytes);
  let pixels = null;
  for (let i = 2, count = 0; i + 4 <= bytes.length && count < 512; count++) {
    if (bytes[i++] !== 255) return null;
    while (bytes[i] === 255) i++;
    if (i + 3 > bytes.length) return null;
    const marker = bytes[i++];
    const length = bytes.readUInt16BE(i);
    if (length < 2 || i + length > bytes.length || marker === 0xe1) return null;
    if (marker === 0xda) return pixels;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 8 || pixels) return null;
      pixels = { height: bytes.readUInt16BE(i + 3), width: bytes.readUInt16BE(i + 5) };
    }
    i += length;
  }
  return null;
}

export function imageFitEstimator(bytes: Buffer) {
  const pixels = dimensions(bytes);
  return (frame: IdmlImageFrameRecord, mode: 'cover' | 'contain') => {
    const b = frame.worldBounds;
    if (!b || !pixels || frame.resolutionConfidence !== 'exact') return null;
    const fit = estimateFrameFit(pixels, { width: b.right - b.left, height: b.bottom - b.top }, mode);
    return fit && { pixels, ...fit, evidence: 'approximate-structural-idml' as const };
  };
}
