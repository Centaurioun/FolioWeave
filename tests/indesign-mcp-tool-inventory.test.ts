import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildToolInventory } from '../tools/indesign-mcp/tool-inventory.mjs';
import { classify } from '../tools/indesign-mcp/guard.mjs';

test('inventory preserves each actual tool schema and defaults every tool to a policy state', () => {
  const tools = [
    { name: 'document_listOpen', inputSchema: { type: 'object', properties: {} } },
    { name: 'document_save', inputSchema: { type: 'object', properties: { document_id: { type: 'string' } } } },
    { name: 'export_pdf', inputSchema: { type: 'object', properties: { document_id: { type: 'string' }, output_path: { type: 'string' } } } },
    { name: 'script_run', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
    { name: 'group_list', inputSchema: { type: 'object', properties: {} } },
    { name: 'list_applyToParagraph', inputSchema: { type: 'object', properties: {} } },
    { name: 'export_getSwatches', inputSchema: { type: 'object', properties: {} } },
    { name: 'export_document', inputSchema: { type: 'object', properties: {} } },
    { name: 'mystery_operation', inputSchema: { type: 'object', properties: {} } },
  ];
  const inventory = buildToolInventory(tools, { expectedCount: tools.length });
  assert.deepEqual(inventory.tools.map(tool => tool.name), tools.map(tool => tool.name));
  assert.equal(inventory.tools[0].authorization, 'enabled-read-only-no-arguments');
  assert.equal(inventory.tools[1].operationClass, 'write');
  assert.deepEqual(inventory.tools[1].targetFields, ['document_id']);
  assert.equal(inventory.tools[2].operationClass, 'export');
  assert.equal(inventory.tools[2].approvalPolicy, 'pending-output-bound-review');
  assert.equal(inventory.tools[3].operationClass, 'script');
  assert.equal(inventory.tools[3].authorization, 'refused');
  assert.equal(inventory.tools[3].approvalPolicy, 'refuse-arbitrary-script');
  assert.equal(inventory.tools[4].operationClass, 'read');
  assert.equal(inventory.tools[5].operationClass, 'write');
  assert.equal(inventory.tools[6].operationClass, 'read');
  assert.equal(inventory.tools[7].operationClass, 'export');
  assert.equal(inventory.tools[8].operationClass, 'unknown');
  assert.equal(inventory.tools[8].authorization, 'pending-approval');
  assert.match(inventory.tools[2].classificationBasis, /heuristic/);
});

test('checked-in inventory deterministically matches the pinned 197-tool discovery and gateway allowlist', () => {
  const inventoryPath = path.join(process.cwd(), 'tools/indesign-mcp/tool-inventory.json');
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
  assert.equal(inventory.catalogCount, 197);
  assert.deepEqual(buildToolInventory(inventory.tools), inventory);
  assert.equal(inventory.enabledCount, 1);
  assert.equal(inventory.pendingApprovalCount, 194);
  assert.equal(inventory.refusedCount, 2);
  for (const tool of inventory.tools) {
    assert.equal(classify(tool.name) === 'read-only', tool.name === 'document_listOpen');
    if (tool.name !== 'document_listOpen') assert.notEqual(tool.authorization, 'enabled-read-only-no-arguments');
  }
});

test('inventory rejects missing, duplicate, malformed, and incomplete catalogs', () => {
  assert.throws(() => buildToolInventory([], { expectedCount: 1 }), /expected 1 tools/);
  assert.throws(() => buildToolInventory([
    { name: 'same', inputSchema: { type: 'object' } },
    { name: 'same', inputSchema: { type: 'object' } },
  ], { expectedCount: 2 }), /duplicate tool name/);
  assert.throws(() => buildToolInventory([{ name: 'missing-schema' }], { expectedCount: 1 }), /input schema/);
  assert.throws(() => buildToolInventory([null], { expectedCount: 1 }), /invalid tool/);
});
