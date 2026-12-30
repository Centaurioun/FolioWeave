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

interface TrieStorage {
  readonly uniquePatterns: string[];
  // singleCode[node]: -1 = leaf (0 children), >= 0 = single child code unit, -2 = multi-child in branchMap
  readonly singleCode: number[];
  readonly singleChild: number[];
  readonly branchMap: Map<number, Map<number, number>>;
  readonly outputPatternIds: number[];
}

interface CompiledAutomaton {
  readonly uniquePatterns: readonly string[];
  readonly singleCode: readonly number[];
  readonly singleChild: readonly number[];
  readonly branchMap: ReadonlyMap<number, ReadonlyMap<number, number>>;
  readonly fail: Int32Array;
  readonly dictLink: Int32Array;
  readonly outputIdArray: Int32Array;
}

interface TransitionTable {
  readonly singleCode: readonly number[];
  readonly singleChild: readonly number[];
  readonly branchMap: ReadonlyMap<number, ReadonlyMap<number, number>>;
}

function getChild(table: TransitionTable, node: number, code: number): number {
  const sc = table.singleCode[node]!;
  if (sc >= 0) {
    return sc === code ? table.singleChild[node]! : -1;
  }
  if (sc === -1) return -1;
  return table.branchMap.get(node)!.get(code) ?? -1;
}

function addChild(trie: TrieStorage, node: number, code: number): number {
  const child = trie.singleCode.length;
  trie.singleCode.push(-1);
  trie.singleChild.push(-1);
  trie.outputPatternIds.push(-1);

  const sc = trie.singleCode[node]!;
  if (sc === -1) {
    trie.singleCode[node] = code;
    trie.singleChild[node] = child;
    return child;
  }

  if (sc >= 0) {
    const map = new Map<number, number>();
    map.set(sc, trie.singleChild[node]!);
    map.set(code, child);
    trie.branchMap.set(node, map);
    trie.singleCode[node] = -2;
    return child;
  }

  trie.branchMap.get(node)!.set(code, child);
  return child;
}

function insertPattern(trie: TrieStorage, pattern: string): void {
  let node = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const code = pattern.charCodeAt(i);
    const next = getChild(trie, node, code);
    node = next !== -1 ? next : addChild(trie, node, code);
  }

  if (trie.outputPatternIds[node] === -1) {
    const patternId = trie.uniquePatterns.length;
    trie.uniquePatterns.push(pattern);
    trie.outputPatternIds[node] = patternId;
  }
}

function buildTrie(
  patterns: Iterable<string>,
  maxPatternLength?: number,
): TrieStorage {
  const trie: TrieStorage = {
    uniquePatterns: [],
    singleCode: [-1],
    singleChild: [-1],
    branchMap: new Map<number, Map<number, number>>(),
    outputPatternIds: [-1],
  };

  for (const pattern of patterns) {
    if (pattern.length === 0) continue;
    if (maxPatternLength !== undefined && pattern.length > maxPatternLength) {
      continue;
    }
    insertPattern(trie, pattern);
  }

  return trie;
}

interface FailureLinkBuilder {
  readonly trie: TrieStorage;
  readonly fail: Int32Array;
  readonly dictLink: Int32Array;
  readonly queue: Int32Array;
  tail: number;
}

interface ScanContext {
  readonly automaton: CompiledAutomaton;
  readonly text: string;
  readonly seenPattern: Uint8Array;
  readonly matched: Set<string>;
}

function enqueueRootChildren(builder: FailureLinkBuilder): void {
  const { trie, fail, dictLink, queue } = builder;
  const rootCode = trie.singleCode[0]!;
  if (rootCode >= 0) {
    const child = trie.singleChild[0]!;
    fail[child] = 0;
    dictLink[child] = -1;
    queue[0] = child;
    builder.tail = 1;
    return;
  }
  if (rootCode !== -2) {
    return;
  }

  for (const child of trie.branchMap.get(0)!.values()) {
    fail[child] = 0;
    dictLink[child] = -1;
    queue[builder.tail] = child;
    builder.tail += 1;
  }
}

function resolveFailureNode(
  builder: FailureLinkBuilder,
  startFallback: number,
  code: number,
): number {
  let fallback = startFallback;
  let nextFail = getChild(builder.trie, fallback, code);
  while (fallback !== 0 && nextFail === -1) {
    fallback = builder.fail[fallback]!;
    nextFail = getChild(builder.trie, fallback, code);
  }
  return nextFail === -1 ? 0 : nextFail;
}

function linkChild(
  builder: FailureLinkBuilder,
  current: number,
  code: number,
  child: number,
): void {
  const { trie, fail, dictLink, queue } = builder;
  const resolvedFail = resolveFailureNode(builder, fail[current]!, code);
  fail[child] = resolvedFail;
  dictLink[child] =
    trie.outputPatternIds[resolvedFail] !== -1
      ? resolvedFail
      : dictLink[resolvedFail]!;
  queue[builder.tail] = child;
  builder.tail += 1;
}

function linkNodeChildren(builder: FailureLinkBuilder, current: number): void {
  const { trie } = builder;
  const sc = trie.singleCode[current]!;
  if (sc >= 0) {
    linkChild(builder, current, sc, trie.singleChild[current]!);
    return;
  }
  if (sc !== -2) {
    return;
  }

  for (const [code, child] of trie.branchMap.get(current)!.entries()) {
    linkChild(builder, current, code, child);
  }
}

function buildFailureLinks(trie: TrieStorage): {
  readonly fail: Int32Array;
  readonly dictLink: Int32Array;
} {
  const nodeCount = trie.singleCode.length;
  const fail = new Int32Array(nodeCount);
  const dictLink = new Int32Array(nodeCount);
  dictLink.fill(-1);

  const builder: FailureLinkBuilder = {
    trie,
    fail,
    dictLink,
    queue: new Int32Array(nodeCount),
    tail: 0,
  };
  enqueueRootChildren(builder);

  let head = 0;
  while (head < builder.tail) {
    const current = builder.queue[head]!;
    head += 1;
    linkNodeChildren(builder, current);
  }

  return { fail, dictLink };
}

function advanceState(
  automaton: CompiledAutomaton,
  currentState: number,
  code: number,
): number {
  let state = currentState;
  let next = getChild(automaton, state, code);
  while (state !== 0 && next === -1) {
    state = automaton.fail[state]!;
    next = getChild(automaton, state, code);
  }
  return next === -1 ? 0 : next;
}

function collectMatchesAtState(ctx: ScanContext, state: number): void {
  const { automaton, seenPattern, matched } = ctx;
  let outNode =
    automaton.outputIdArray[state] !== -1 ? state : automaton.dictLink[state]!;
  while (outNode !== -1) {
    const patternId = automaton.outputIdArray[outNode]!;
    if (seenPattern[patternId] === 1) {
      return;
    }
    seenPattern[patternId] = 1;
    matched.add(automaton.uniquePatterns[patternId]!);
    outNode = automaton.dictLink[outNode]!;
  }
}

function scanRange(ctx: ScanContext, range: TextRange): void {
  let state = 0;
  const start = Math.max(0, range.start);
  const end = Math.min(ctx.text.length, range.end);

  for (let pos = start; pos < end; pos += 1) {
    state = advanceState(ctx.automaton, state, ctx.text.charCodeAt(pos));
    collectMatchesAtState(ctx, state);
  }
}

function findMatchedPatterns(
  automaton: CompiledAutomaton,
  text: string,
  ranges: ReadonlyArray<TextRange>,
): Set<string> {
  const matched = new Set<string>();
  if (automaton.uniquePatterns.length === 0 || ranges.length === 0) {
    return matched;
  }

  const ctx: ScanContext = {
    automaton,
    text,
    seenPattern: new Uint8Array(automaton.uniquePatterns.length),
    matched,
  };
  for (const range of ranges) {
    scanRange(ctx, range);
  }
  return matched;
}

export function createUtf16AhoCorasick(
  patterns: Iterable<string>,
  maxPatternLength?: number,
): Utf16AhoCorasickAutomaton {
  const trie = buildTrie(patterns, maxPatternLength);
  const { fail, dictLink } = buildFailureLinks(trie);
  const automaton: CompiledAutomaton = {
    uniquePatterns: trie.uniquePatterns,
    singleCode: trie.singleCode,
    singleChild: trie.singleChild,
    branchMap: trie.branchMap,
    fail,
    dictLink,
    outputIdArray: Int32Array.from(trie.outputPatternIds),
  };

  return {
    findMatchedPatternsInRanges(
      text: string,
      ranges: ReadonlyArray<TextRange>,
    ): Set<string> {
      return findMatchedPatterns(automaton, text, ranges);
    },
  };
}
