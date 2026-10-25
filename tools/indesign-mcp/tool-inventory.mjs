import { createHash } from 'node:crypto';

const SCRIPT = /(?:^|[_-])(?:script|javascript|extendscript|eval)(?:$|[_-])|executescript/i;
const EXPORT_FAMILY = /(?:^|[_-])(?:export|render|pdf|publish|package)(?:$|[_-])/i;
const WRITE_VERBS = new Set('create open close save write set update delete remove add insert replace move duplicate apply format convert import place resize reorder rename link unlink group ungroup define select adjust rotate scale align distribute synchronize merge release embed tag toggle undo redo'.split(' '));
const READ_VERBS = new Set('get list read find search query inspect check validate analyze compare count status info metadata structure extract detect missing preview preflight'.split(' '));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function nameWords(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word.toLowerCase());
}
function classifyOperation(tool) {
  if (tool.name === 'document_listOpen') return 'read';
  if (SCRIPT.test(tool.name) || /execute arbitrary (?:javascript|script)/i.test(tool.description ?? '')) return 'script';
  const words = nameWords(tool.name);
  const operationIndex = words.reduce((last, word, index) => WRITE_VERBS.has(word) || READ_VERBS.has(word) ? index : last, -1);
  if (operationIndex >= 0) return WRITE_VERBS.has(words[operationIndex]) ? 'write' : 'read';
  if (EXPORT_FAMILY.test(tool.name)) return 'export';
  return 'unknown';
}

function propertyNames(schema) {
  if (!isObject(schema) || !isObject(schema.properties)) return [];
  return Object.keys(schema.properties).sort();
}

export function buildToolInventory(tools, { expectedCount = 197 } = {}) {
  if (!Array.isArray(tools) || tools.length !== expectedCount) {
    throw new Error(`expected ${expectedCount} tools, received ${Array.isArray(tools) ? tools.length : 'invalid catalog'}`);
  }
  const seen = new Set();
  const inventory = tools.map(tool => {
    if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name || !isObject(tool.inputSchema)) {
      throw new Error('invalid tool or input schema in catalog');
    }
    if (seen.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
    seen.add(tool.name);
    const operationClass = classifyOperation(tool);
    const props = propertyNames(tool.inputSchema);
    const targetFields = props.filter(name => /(?:document|target|story|page|frame|layer|spread|object)(?:_?id|_?name|_?index)?/i.test(name));
    const outputPathFields = props.filter(name => /(?:output|destination|export|file|path)/i.test(name));
    const authorization = operationClass === 'script'
      ? 'refused'
      : tool.name === 'document_listOpen' && operationClass === 'read'
        ? 'enabled-read-only-no-arguments'
        : 'pending-approval';
    const approvalPolicy = authorization === 'refused'
      ? 'refuse-arbitrary-script'
      : authorization === 'enabled-read-only-no-arguments'
        ? 'single-no-argument-read-only-capability'
        : operationClass === 'write'
          ? 'pending-derivative-and-exact-target-review'
          : operationClass === 'export'
            ? 'pending-output-bound-review'
            : operationClass === 'read'
              ? 'pending-read-scope-review'
              : 'blocked-unclassified';
    return {
      name: tool.name,
      description: String(tool.description ?? ''),
      inputSchema: tool.inputSchema,
      execution: tool.execution ?? null,
      operationClass,
      targetFields,
      outputPathFields,
      authorization,
      approvalPolicy,
      dispatchTestStatus: tool.name === 'document_listOpen'
        ? 'controlled-read-only-macOS-smoke-only'
        : 'not-native-dispatched',
      classificationBasis: 'heuristic from tool name, description, and declared schema; handler semantics require review',
    };
  });
  return {
    formatVersion: 1,
    source: { repository: 'https://github.com/nutriandrea/adobe-indesign-mcp', commit: '26b01ad2876cfa00e2cfc88dad575a6c2ef95a78', packageVersion: '1.6.1' },
    catalogCount: inventory.length,
    discoverySha256: createHash('sha256').update(JSON.stringify(tools.map(tool => ({
      name: tool.name,
      description: String(tool.description ?? ''),
      inputSchema: tool.inputSchema,
      execution: tool.execution ?? null,
    })))).digest('hex'),
    enabledCount: inventory.filter(tool => tool.authorization === 'enabled-read-only-no-arguments').length,
    refusedCount: inventory.filter(tool => tool.authorization === 'refused').length,
    pendingApprovalCount: inventory.filter(tool => tool.authorization === 'pending-approval').length,
    classificationLimit: 'This inventory is deterministic discovery metadata, not an audited authorization decision. Only the gateway allowlist is executable.',
    tools: inventory,
  };
}

if (process.argv[1] && process.argv[1].endsWith('/tool-inventory.mjs')) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    const parsed = JSON.parse(input);
    const result = buildToolInventory(Array.isArray(parsed) ? parsed : parsed.tools);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`[FolioWeave MCP] ${error instanceof Error ? error.message : 'Invalid tool inventory'}\n`);
    process.exitCode = 1;
  }
}
