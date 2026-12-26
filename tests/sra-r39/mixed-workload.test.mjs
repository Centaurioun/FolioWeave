import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MixedSortedBuckets,
  MixedSortOnRead,
  createMixedFixture,
  createMixedTrace,
  validateStrategyAgainstOracle,
} from '../../experiments/sra-r39/mixed-workload.mjs';

test('EXP-03 mixed trace includes exact ratios and insert/update/delete across positions', () => {
  for (const ratio of ['99:1', '90:10', '50:50']) {
    for (const position of ['head', 'middle', 'tail']) {
      const trace = createMixedTrace({ selectedCount: 100, ratio, position, seed: 410071, operationCount: 1_000 });
      const counts = Object.groupBy(trace.operations, (operation) => operation.type);
      assert.equal(trace.operations.length, 1_000);
      assert.equal(counts.read.length / 1_000, Number(ratio.split(':')[0]) / 100);
      assert.ok(counts.insert.length > 0);
      assert.ok(counts.update.length > 0);
      assert.ok(counts.delete.length > 0);
      assert.ok(trace.operations.filter((operation) => operation.type !== 'read').every((operation) => operation.position === position));
    }
  }
});

test('EXP-03 indexed and sort-on-read strategies match oracle pages and final state', () => {
  for (const position of ['head', 'middle', 'tail']) {
    const fixture = createMixedFixture(100, 2, 10);
    const trace = createMixedTrace({ selectedCount: 100, ratio: '90:10', position, seed: 9917, operationCount: 1_000 });
    assert.equal(validateStrategyAgainstOracle(MixedSortedBuckets, fixture, trace.operations, trace.expectedFinal), true);
    assert.equal(validateStrategyAgainstOracle(MixedSortOnRead, fixture, trace.operations, trace.expectedFinal), true);
  }
});

test('EXP-03 counters include index shifts, project visits, copies and full response envelope bytes', () => {
  const fixture = createMixedFixture(100, 0, 0);
  const trace = createMixedTrace({ selectedCount: 100, ratio: '50:50', position: 'middle', seed: 223, operationCount: 100 });
  const indexed = new MixedSortedBuckets(fixture);
  const sortedOnRead = new MixedSortOnRead(fixture);
  for (const operation of trace.operations) {
    indexed.apply(operation);
    sortedOnRead.apply(operation);
  }
  assert.ok(indexed.counters.binarySearchSteps > 0);
  assert.ok(indexed.counters.arrayEntriesShifted > 0);
  assert.ok(indexed.counters.recordVisits > 0);
  assert.ok(indexed.counters.serializedBytes > 0);
  assert.ok(sortedOnRead.counters.comparisons > 0);
  assert.ok(sortedOnRead.counters.entriesCopied > indexed.counters.entriesCopied);
  assert.equal(JSON.stringify(indexed.snapshot()), JSON.stringify(sortedOnRead.snapshot()));
});
