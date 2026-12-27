/**
 * Lightweight zero-dependency Aho-Corasick automaton over raw UTF-16 code units.
 *
 * Operates without case folding or locale normalization so matches are 100%
 * identical to `String.prototype.indexOf` across Turkish diacritics
 * (`ğüşiöçİĞÜŞÖÇ`, `I/İ/ı/i`) and arbitrary Unicode text.
 *
 * Uses a compact single-child inline transition representation so non-branching
 * trie paths avoid per-node Map allocations.
 */

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

export interface Utf16AhoCorasickAutomaton {
  findMatchedPatternsInRanges(
    text: string,
    ranges: ReadonlyArray<TextRange>,
  ): Set<string>;
}

export function createUtf16AhoCorasick(
  patterns: Iterable<string>,
  maxPatternLength?: number,
): Utf16AhoCorasickAutomaton {
  const uniquePatterns: string[] = [];
  // singleCode[node]: -1 = leaf (0 children), >= 0 = single child code unit, -2 = multi-child in branchMap
  const singleCode: number[] = [-1];
  const singleChild: number[] = [-1];
  const branchMap = new Map<number, Map<number, number>>();
  const outputPatternIds: number[] = [-1];

  const getChild = (node: number, code: number): number => {
    const sc = singleCode[node]!;
    if (sc >= 0) {
      return sc === code ? singleChild[node]! : -1;
    }
    if (sc === -1) return -1;
    return branchMap.get(node)!.get(code) ?? -1;
  };

  const addChild = (node: number, code: number): number => {
    const child = singleCode.length;
    singleCode.push(-1);
    singleChild.push(-1);
    outputPatternIds.push(-1);

    const sc = singleCode[node]!;
    if (sc === -1) {
      singleCode[node] = code;
      singleChild[node] = child;
    } else if (sc >= 0) {
      const map = new Map<number, number>();
      map.set(sc, singleChild[node]!);
      map.set(code, child);
      branchMap.set(node, map);
      singleCode[node] = -2;
    } else {
      branchMap.get(node)!.set(code, child);
    }
    return child;
  };

  for (const pattern of patterns) {
    if (pattern.length === 0) continue;
    if (maxPatternLength !== undefined && pattern.length > maxPatternLength) continue;

    let node = 0;
    for (let i = 0; i < pattern.length; i += 1) {
      const code = pattern.charCodeAt(i);
      const next = getChild(node, code);
      node = next !== -1 ? next : addChild(node, code);
    }

    if (outputPatternIds[node] === -1) {
      const patternId = uniquePatterns.length;
      uniquePatterns.push(pattern);
      outputPatternIds[node] = patternId;
    }
  }

  const nodeCount = singleCode.length;
  const fail = new Int32Array(nodeCount);
  const dictLink = new Int32Array(nodeCount);
  dictLink.fill(-1);

  const queue = new Int32Array(nodeCount);
  let head = 0;
  let tail = 0;

  const rootCode = singleCode[0]!;
  if (rootCode >= 0) {
    const child = singleChild[0]!;
    fail[child] = 0;
    dictLink[child] = -1;
    queue[tail] = child;
    tail += 1;
  } else if (rootCode === -2) {
    for (const child of branchMap.get(0)!.values()) {
      fail[child] = 0;
      dictLink[child] = -1;
      queue[tail] = child;
      tail += 1;
    }
  }

  const linkChild = (current: number, code: number, child: number): void => {
    let fallback = fail[current]!;
    let nextFail = getChild(fallback, code);
    while (fallback !== 0 && nextFail === -1) {
      fallback = fail[fallback]!;
      nextFail = getChild(fallback, code);
    }
    const resolvedFail = nextFail === -1 ? 0 : nextFail;
    fail[child] = resolvedFail;
    dictLink[child] =
      outputPatternIds[resolvedFail] !== -1 ? resolvedFail : dictLink[resolvedFail]!;
    queue[tail] = child;
    tail += 1;
  };

  while (head < tail) {
    const current = queue[head]!;
    head += 1;

    const sc = singleCode[current]!;
    if (sc >= 0) {
      linkChild(current, sc, singleChild[current]!);
    } else if (sc === -2) {
      for (const [code, child] of branchMap.get(current)!.entries()) {
        linkChild(current, code, child);
      }
    }
  }

  const outputIdArray = Int32Array.from(outputPatternIds);

  return {
    findMatchedPatternsInRanges(
      text: string,
      ranges: ReadonlyArray<TextRange>,
    ): Set<string> {
      const matched = new Set<string>();
      if (uniquePatterns.length === 0 || ranges.length === 0) {
        return matched;
      }

      const seenPattern = new Uint8Array(uniquePatterns.length);

      for (const range of ranges) {
        let state = 0;
        const start = Math.max(0, range.start);
        const end = Math.min(text.length, range.end);

        for (let pos = start; pos < end; pos += 1) {
          const code = text.charCodeAt(pos);
          let next = getChild(state, code);
          while (state !== 0 && next === -1) {
            state = fail[state]!;
            next = getChild(state, code);
          }
          state = next === -1 ? 0 : next;

          let outNode =
            outputIdArray[state] !== -1 ? state : dictLink[state]!;
          while (outNode !== -1) {
            const patternId = outputIdArray[outNode]!;
            if (seenPattern[patternId] === 1) {
              break;
            }
            seenPattern[patternId] = 1;
            matched.add(uniquePatterns[patternId]!);
            outNode = dictLink[outNode]!;
          }
        }
      }

      return matched;
    },
  };
}
