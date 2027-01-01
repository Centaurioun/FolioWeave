import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionGroupError,
  MAX_DECISION_GROUP_LIMIT,
  MAX_DECISION_INPUTS,
  groupIssueDecisions,
  type DecisionGroupRow,
  type IssueDecision,
} from '../src/server/production/decision-groups.ts';

function rowAt(rows: readonly DecisionGroupRow[], index: number): DecisionGroupRow {
  const row = rows[index];
  assert.ok(row !== undefined, `Expected row at index ${index}`);
  return row;
}

test('preserves recovery before retry and first occurrence order', () => {
  const decisions: IssueDecision[] = [
    { code: 'RECONCILE_BEFORE_RETRY', tool: 'list_issue_outputs' },
    { code: 'AWAIT_EDITOR', tool: 'get_proposal_status', requestId: 'req-1' },
    { code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: 2 },
    { code: 'RECONCILE_BEFORE_RETRY', tool: 'list_issue_outputs' },
    { code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: 2 },
  ];

  const result = groupIssueDecisions(decisions, 0, 10);

  assert.equal(result.totalInputs, 5);
  assert.equal(result.totalGroups, 3);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(
    result.rows.map((r) => ({ code: r.decision.code, indices: r.indices, multiplicity: r.multiplicity })),
    [
      { code: 'RECONCILE_BEFORE_RETRY', indices: [0, 3], multiplicity: 2 },
      { code: 'AWAIT_EDITOR', indices: [1], multiplicity: 1 },
      { code: 'REVIEW_IMAGE', indices: [2, 4], multiplicity: 2 },
    ],
  );
});

test('keeps distinct requests at the same position separate and never merges approvals', () => {
  const decisions: IssueDecision[] = [
    { code: 'AWAIT_EDITOR', tool: 'get_proposal_status', position: 4, requestId: 'req-a' },
    { code: 'AWAIT_EDITOR', tool: 'get_proposal_status', position: 4, requestId: 'req-b' },
    { code: 'AWAIT_EDITOR', tool: 'get_proposal_status', position: 4 },
    { code: 'AWAIT_EDITOR', tool: 'get_proposal_status', position: 4, requestId: 'req-a' },
  ];

  const result = groupIssueDecisions(decisions, 0, 10);

  assert.equal(result.totalInputs, 4);
  assert.equal(result.totalGroups, 3);
  assert.deepEqual(
    result.rows.map((r) => ({ requestId: r.decision.requestId, indices: r.indices, multiplicity: r.multiplicity })),
    [
      { requestId: 'req-a', indices: [0, 3], multiplicity: 2 },
      { requestId: 'req-b', indices: [1], multiplicity: 1 },
      { requestId: undefined, indices: [2], multiplicity: 1 },
    ],
  );
});

test('separates groups when any single Decision field differs', () => {
  const base: IssueDecision = {
    code: 'REVIEW_IMAGE',
    tool: 'inspect_image_plan',
    position: 2,
    count: 1,
    requestId: 'req-1',
  };
  const decisions: IssueDecision[] = [
    base,
    { ...base, code: 'REVIEW_IMAGE_ALT' },
    { ...base, tool: 'review_issue_sources' },
    { ...base, position: 3 },
    { ...base, count: 2 },
    { ...base, requestId: 'req-2' },
    { ...base },
  ];

  const result = groupIssueDecisions(decisions, 0, 10);

  assert.equal(result.totalInputs, 7);
  assert.equal(result.totalGroups, 6);
  assert.deepEqual(rowAt(result.rows, 0).indices, [0, 6]);
  assert.equal(rowAt(result.rows, 0).multiplicity, 2);
});

test('groups duplicates across raw page boundaries (size 12) before paginating', () => {
  const decisions: IssueDecision[] = [];
  for (let i = 0; i < 12; i += 1) {
    decisions.push({ code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: i + 1 });
  }
  decisions.push({ code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: 1 });
  decisions.push({ code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: 12 });

  const result = groupIssueDecisions(decisions, 0, 12);

  assert.equal(result.totalInputs, 14);
  assert.equal(result.totalGroups, 12);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(rowAt(result.rows, 0).indices, [0, 12]);
  assert.equal(rowAt(result.rows, 0).multiplicity, 2);
  assert.deepEqual(rowAt(result.rows, 11).indices, [11, 13]);
  assert.equal(rowAt(result.rows, 11).multiplicity, 2);
});

test('distinguishes absent count from zero count and never sums count', () => {
  const withExplicitUndefined = {
    code: 'REVIEW_TEMPLATE_CONTENT',
    tool: 'inspect_template_remainders',
    position: undefined,
    count: undefined,
    requestId: undefined,
  } as unknown as IssueDecision;

  const decisions: IssueDecision[] = [
    { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders' },
    { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 0 },
    { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 3 },
    { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 3 },
    { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 0 },
    withExplicitUndefined,
  ];

  const result = groupIssueDecisions(decisions, 0, 10);

  assert.equal(result.totalInputs, 6);
  assert.equal(result.totalGroups, 3);
  assert.deepEqual(rowAt(result.rows, 0), {
    decision: { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders' },
    indices: [0, 5],
    multiplicity: 2,
  });
  assert.equal('position' in rowAt(result.rows, 0).decision, false);
  assert.equal('count' in rowAt(result.rows, 0).decision, false);
  assert.equal('requestId' in rowAt(result.rows, 0).decision, false);
  assert.deepEqual(rowAt(result.rows, 1), {
    decision: { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 0 },
    indices: [1, 4],
    multiplicity: 2,
  });
  assert.deepEqual(rowAt(result.rows, 2), {
    decision: { code: 'REVIEW_TEMPLATE_CONTENT', tool: 'inspect_template_remainders', count: 3 },
    indices: [2, 3],
    multiplicity: 2,
  });
  assert.equal(rowAt(result.rows, 2).decision.count, 3);
});

test('preserves unknown codes and resists object-key, delimiter, NUL, and surrogate hazards', () => {
  const nullProtoDecision = Object.assign(Object.create(null) as Record<string, unknown>, {
    code: 'NULL_PROTO_CODE',
    tool: 'custom_tool',
  }) as IssueDecision;

  const decisions: IssueDecision[] = [
    { code: 'FUTURE_UNKNOWN_CODE', tool: 'custom_review_tool', position: 1 },
    { code: '__proto__', tool: 'constructor', requestId: 'toString' },
    { code: 'toString', tool: 'hasOwnProperty', requestId: 'valueOf' },
    { code: 'A|S1:B', tool: 'C', requestId: 'U' },
    { code: 'A', tool: 'B|S1:C', requestId: 'U' },
    { code: 'A', tool: 'B|S1:C' },
    { code: 'A', tool: 'B|S1:C', requestId: '' },
    { code: '__proto__', tool: 'constructor', requestId: 'toString' },
    { code: 'A\u0000B', tool: 'C' },
    { code: 'A', tool: '\u0000BC' },
    { code: 'SURROGATE_\uD800', tool: 't' },
    { code: 'SURROGATE_\uD801', tool: 't' },
    nullProtoDecision,
  ];

  const result = groupIssueDecisions(decisions, 0, 20);

  assert.equal(result.totalInputs, 13);
  assert.equal(result.totalGroups, 12);
  assert.equal(rowAt(result.rows, 0).decision.code, 'FUTURE_UNKNOWN_CODE');
  assert.deepEqual(rowAt(result.rows, 1).indices, [1, 7]);
  assert.equal(rowAt(result.rows, 1).multiplicity, 2);
  assert.equal(rowAt(result.rows, 3).decision.code, 'A|S1:B');
  assert.equal(rowAt(result.rows, 4).decision.code, 'A');
  assert.equal(rowAt(result.rows, 4).decision.requestId, 'U');
  assert.equal('requestId' in rowAt(result.rows, 5).decision, false);
  assert.equal(rowAt(result.rows, 6).decision.requestId, '');
  assert.equal(rowAt(result.rows, 7).decision.code, 'A\u0000B');
  assert.equal(rowAt(result.rows, 8).decision.tool, '\u0000BC');
  assert.equal(rowAt(result.rows, 9).decision.code, 'SURROGATE_\uD800');
  assert.equal(rowAt(result.rows, 10).decision.code, 'SURROGATE_\uD801');
  assert.equal(rowAt(result.rows, 11).decision.code, 'NULL_PROTO_CODE');
});

test('pagination reconstructs all unique groups and handles exact boundaries', () => {
  const decisions: IssueDecision[] = [];
  for (let i = 0; i < 25; i += 1) {
    decisions.push({ code: `CODE_${i % 10}`, tool: 'review_tool', position: i % 10 });
  }

  const collected: DecisionGroupRow[] = [];
  let offset: number | null = 0;
  let pages = 0;

  while (offset !== null) {
    const page = groupIssueDecisions(decisions, offset, 3);
    assert.equal(page.totalInputs, 25);
    assert.equal(page.totalGroups, 10);
    collected.push(...page.rows);
    offset = page.nextOffset;
    pages += 1;
  }

  assert.equal(pages, 4);
  assert.equal(collected.length, 10);

  const seenIndices: number[] = [];
  let totalMultiplicity = 0;
  for (const row of collected) {
    seenIndices.push(...row.indices);
    totalMultiplicity += row.multiplicity;
  }
  seenIndices.sort((a, b) => a - b);

  assert.equal(totalMultiplicity, decisions.length);
  assert.deepEqual(
    seenIndices,
    Array.from({ length: decisions.length }, (_, i) => i),
  );

  const singlePage = groupIssueDecisions(decisions, 0, 1);
  assert.equal(singlePage.rows.length, 1);
  assert.equal(singlePage.nextOffset, 1);

  const lastSingle = groupIssueDecisions(decisions, 9, 1);
  assert.equal(lastSingle.rows.length, 1);
  assert.equal(lastSingle.nextOffset, null);

  const exactEnd = groupIssueDecisions(decisions, 5, 5);
  assert.equal(exactEnd.rows.length, 5);
  assert.equal(exactEnd.nextOffset, null);

  const atTotalGroups = groupIssueDecisions(decisions, 10, 5);
  assert.deepEqual(atTotalGroups, { totalGroups: 10, totalInputs: 25, nextOffset: null, rows: [] });
});

test('keeps inputs immutable, isolates post-call caller mutations, and is deterministic', () => {
  const item: IssueDecision = Object.freeze({
    code: 'REVIEW_IMAGE',
    tool: 'inspect_image_plan',
    position: 1,
    count: 2,
    requestId: 'req-1',
  });
  const decisions = Object.freeze([item, item]);
  const snapshot = JSON.stringify(decisions);

  const first = groupIssueDecisions(decisions, 0, 5);
  const second = groupIssueDecisions(decisions, 0, 5);
  const firstRow = rowAt(first.rows, 0);

  assert.equal(JSON.stringify(decisions), snapshot);
  assert.deepEqual(first, second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.rows), true);
  assert.equal(Object.isFrozen(firstRow), true);
  assert.equal(Object.isFrozen(firstRow.decision), true);
  assert.equal(Object.isFrozen(firstRow.indices), true);
  assert.notEqual(firstRow.decision, item);

  const mutableItem = { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs', count: 1 };
  const mutableList = [mutableItem];
  const isolated = groupIssueDecisions(mutableList, 0, 5);
  mutableItem.count = 99;
  mutableList.push({ code: 'OTHER', tool: 'other', count: 2 });
  assert.equal(isolated.totalInputs, 1);
  assert.equal(rowAt(isolated.rows, 0).decision.count, 1);
});

test('handles empty input, negative zero normalization, MAX_SAFE_INTEGER offset, and 5000 unique inputs', () => {
  const empty = groupIssueDecisions([], 0, 10);
  assert.deepEqual(empty, { totalGroups: 0, totalInputs: 0, nextOffset: null, rows: [] });

  const negZero = groupIssueDecisions(
    [
      { code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: -0, count: -0 },
      { code: 'REVIEW_IMAGE', tool: 'inspect_image_plan', position: 0, count: 0 },
    ],
    -0,
    5,
  );
  assert.equal(negZero.totalGroups, 1);
  assert.equal(Object.is(rowAt(negZero.rows, 0).decision.position, 0), true);
  assert.equal(Object.is(rowAt(negZero.rows, 0).decision.count, 0), true);

  const hugeOffset = groupIssueDecisions(
    [{ code: 'SELECT_OUTPUT', tool: 'list_issue_outputs' }],
    Number.MAX_SAFE_INTEGER,
    MAX_DECISION_GROUP_LIMIT,
  );
  assert.deepEqual(hugeOffset, { totalGroups: 1, totalInputs: 1, nextOffset: null, rows: [] });

  const uniqueMax: IssueDecision[] = Array.from({ length: MAX_DECISION_INPUTS }, (_, i) => ({
    code: `CODE_${i}`,
    tool: 'inspect_image_plan',
    position: i,
    count: i % 5,
    requestId: `req-${i}`,
  }));
  const start = performance.now();
  const maxPage = groupIssueDecisions(uniqueMax, 4960, MAX_DECISION_GROUP_LIMIT);
  const elapsedMs = performance.now() - start;

  assert.equal(maxPage.totalInputs, MAX_DECISION_INPUTS);
  assert.equal(maxPage.totalGroups, MAX_DECISION_INPUTS);
  assert.equal(maxPage.rows.length, MAX_DECISION_GROUP_LIMIT);
  assert.equal(maxPage.nextOffset, null);
  assert.equal(rowAt(maxPage.rows, 0).decision.code, 'CODE_4960');
  assert.equal(rowAt(maxPage.rows, 39).decision.code, 'CODE_4999');
  assert.ok(elapsedMs < 1000, `Expected 5000 unique inputs to group in <1000ms, got ${elapsedMs.toFixed(2)}ms`);
});

test('validates offset, limit, max inputs, and untrusted input items', () => {
  const validItem: IssueDecision = { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs' };
  const valid: IssueDecision[] = [validItem];

  assert.throws(() => groupIssueDecisions(valid, -1, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');
  assert.throws(() => groupIssueDecisions(valid, 1.5, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');
  assert.throws(() => groupIssueDecisions(valid, Number.NaN, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');
  assert.throws(() => groupIssueDecisions(valid, Number.POSITIVE_INFINITY, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');
  assert.throws(() => groupIssueDecisions(valid, Number.MAX_SAFE_INTEGER + 1, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');
  assert.throws(() => groupIssueDecisions(valid, '0' as unknown as number, 10), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_OFFSET');

  assert.throws(() => groupIssueDecisions(valid, 0, -1), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, 0), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, MAX_DECISION_GROUP_LIMIT + 1), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, 2.5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, Number.NaN), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, Number.POSITIVE_INFINITY), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');
  assert.throws(() => groupIssueDecisions(valid, 0, '10' as unknown as number), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_LIMIT');

  const tooMany = Array.from({ length: MAX_DECISION_INPUTS + 1 }, () => validItem);
  assert.throws(() => groupIssueDecisions(tooMany, 0, 10), (err) => err instanceof DecisionGroupError && err.code === 'TOO_MANY_DECISIONS');

  assert.throws(() => groupIssueDecisions('not-an-array' as unknown as IssueDecision[], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISIONS');
  assert.throws(() => groupIssueDecisions([null as unknown as IssueDecision], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions(['bad' as unknown as IssueDecision], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([[] as unknown as IssueDecision], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');

  const sparse = new Array<IssueDecision>(2);
  sparse[0] = validItem;
  assert.throws(() => groupIssueDecisions(sparse, 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');

  let arrayGetterCalled = false;
  const arrayWithGetter: IssueDecision[] = [];
  Object.defineProperty(arrayWithGetter, 0, {
    enumerable: true,
    get() {
      arrayGetterCalled = true;
      return validItem;
    },
  });
  assert.throws(() => groupIssueDecisions(arrayWithGetter, 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.equal(arrayGetterCalled, false);

  const hugeKey = `${'x'.repeat(120)}\nINJECTED`;
  const withExtra = { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs', [hugeKey]: 'injected' } as unknown as IssueDecision;
  assert.throws(
    () => groupIssueDecisions([withExtra], 0, 5),
    (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM' && !err.message.includes('\n') && err.message.length < 160,
  );

  const sym = Symbol('hidden');
  const withSymbol = { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs', [sym]: 1 } as unknown as IssueDecision;
  assert.throws(() => groupIssueDecisions([withSymbol], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');

  const dateWithFields = Object.assign(new Date(), { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs' }) as unknown as IssueDecision;
  assert.throws(() => groupIssueDecisions([dateWithFields], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');

  let getterCalled = false;
  const withGetter = Object.defineProperty(
    { code: 'SELECT_OUTPUT', tool: 'list_issue_outputs' },
    'count',
    {
      enumerable: true,
      get() {
        getterCalled = true;
        return 1;
      },
    },
  ) as unknown as IssueDecision;
  assert.throws(() => groupIssueDecisions([withGetter], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.equal(getterCalled, false);

  assert.throws(() => groupIssueDecisions([{ code: '', tool: 't' }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: '   ', tool: 't' }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: '' }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: '   ' }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: -1 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: 1.5 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: Number.NaN }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: Number.POSITIVE_INFINITY }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: Number.MAX_SAFE_INTEGER + 1 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', position: '1' as unknown as number }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: -1 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: 1.5 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: Number.NaN }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: Number.POSITIVE_INFINITY }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: Number.MAX_SAFE_INTEGER + 1 }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', count: '1' as unknown as number }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
  assert.throws(() => groupIssueDecisions([{ code: 'C', tool: 't', requestId: 123 as unknown as string }], 0, 5), (err) => err instanceof DecisionGroupError && err.code === 'INVALID_DECISION_ITEM');
});
