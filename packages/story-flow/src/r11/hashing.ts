import type {
  EditorialFlowBlock,
  OverflowFrameAssignmentHashInput,
  TypographyLockSpec,
} from './contracts.ts';

function computeSha256Constants(): { h: number[]; k: number[] } {
  const h: number[] = [];
  const k: number[] = [];
  const primes: number[] = [];
  let candidate = 2;
  while (primes.length < 64) {
    let isPrime = true;
    for (let i = 0; i < primes.length && primes[i] * primes[i] <= candidate; i++) {
      if (candidate % primes[i] === 0) {
        isPrime = false;
        break;
      }
    }
    if (isPrime) {
      primes.push(candidate);
      if (h.length < 8) {
        h.push(Math.floor((Math.sqrt(candidate) % 1) * 0x100000000) >>> 0);
      }
      k.push(Math.floor((Math.cbrt(candidate) % 1) * 0x100000000) >>> 0);
    }
    candidate += 1;
  }
  return { h, k };
}

const SHA256_CONSTANTS = computeSha256Constants();

/**
 * Pure browser-safe FIPS 180-4 SHA-256 hex digest over UTF-8 encoded string.
 * Zero node:* imports, zero Date.now(), zero Math.random().
 */
function sha256HexBrowserSafe(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const hash = SHA256_CONSTANTS.h.slice();
  const k = SHA256_CONSTANTS.k;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = hash;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + hh) >>> 0;
  }

  return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

export function canonicalizeTypography(spec: TypographyLockSpec): string {
  return JSON.stringify([
    spec.fontSizePt,
    spec.leadingPt,
    spec.marginsPt.top,
    spec.marginsPt.right,
    spec.marginsPt.bottom,
    spec.marginsPt.left,
    spec.insetPt.top,
    spec.insetPt.right,
    spec.insetPt.bottom,
    spec.insetPt.left,
    spec.paragraphSpaceBeforePt,
    spec.paragraphSpaceAfterPt,
    spec.tracking,
    spec.horizontalScale,
    spec.avgCharWidthRatio,
  ]);
}

/**
 * Deterministic browser-safe SHA-256 hash over exact Unicode codepoints of
 * block IDs and verbatim block texts (zero `.normalize()`, zero `.trim()`).
 */
export function computeOverflowSourceTextHash(
  blocks: readonly Pick<EditorialFlowBlock, 'sourceBlockId' | 'orderIndex' | 'text'>[]
): string {
  const ordered = [...blocks].sort((a, b) => a.orderIndex - b.orderIndex);
  return sha256HexBrowserSafe(
    JSON.stringify(ordered.map((b) => [b.orderIndex, b.sourceBlockId, b.text]))
  );
}

/**
 * Deterministic browser-safe SHA-256 hash over a canonical TypographyLockSpec.
 */
export function computeOverflowTypographyHash(typography: TypographyLockSpec): string {
  return sha256HexBrowserSafe(canonicalizeTypography(typography));
}

function encodeOptionalNullableString(value: string | null | undefined): [string] | [string, string] {
  if (value === undefined) return ['absent'];
  if (value === null) return ['null'];
  return ['value', value];
}

/**
 * Deterministic browser-safe SHA-256 hash over ordered frame assignments,
 * binding storyId, frameId, pageIndex, pageId, spreadId, exact boundsPt,
 * and locked typography. Distinguishes undefined vs null vs string cleanly.
 */
export function computeOverflowFrameAssignmentsHash(
  frames: readonly OverflowFrameAssignmentHashInput[],
  typography: TypographyLockSpec,
  storyId?: string
): string {
  const canonicalFrames = frames.map((f) => [
    f.storyId ?? storyId ?? '',
    f.frameId,
    f.pageIndex,
    encodeOptionalNullableString(f.pageId),
    encodeOptionalNullableString(f.spreadId),
    f.boundsPt
      ? [f.boundsPt.top, f.boundsPt.left, f.boundsPt.bottom, f.boundsPt.right]
      : null,
  ]);
  return sha256HexBrowserSafe(
    JSON.stringify([canonicalFrames, JSON.parse(canonicalizeTypography(typography))])
  );
}
