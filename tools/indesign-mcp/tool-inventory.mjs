import { createHash } from 'node:crypto';

const SCRIPT = /(?:^|[_-])(?:script|javascript|extendscript|eval)(?:$|[_-])|executescript/i;
const EXPORT_FAMILY = /(?:^|[_-])(?:export|render|pdf|publish|package)(?:$|[_-])/i;
const WRITE_VERBS = new Set('create open close save write set update delete remove add insert replace move duplicate apply format convert import place resize reorder rename link unlink group ungroup define select adjust rotate scale align distribute synchronize merge release embed tag toggle undo redo'.split(' '));
const READ_VERBS = new Set('get list read find search query inspect check validate analyze compare count status info metadata structure extract detect missing preview preflight'.split(' '));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SEMANTIC_REVIEW = Object.freeze({
  document_listOpen: {
    operationClass: 'read', source: 'src/handlers/DocumentHandler.ts',
    rationale: 'Enumerates every open document name and path; currently permitted only with a same-call zero-document guard.',
    targetMode: 'no-target-zero-document-only',
  },
  font_list: {
    operationClass: 'read', source: 'src/handlers/FontHandler.ts',
    rationale: 'Reads app.fonts family/style/postscript/type values and does not resolve or inspect a document.',
    targetMode: 'application-global-no-document-target',
  },
  list_restartNumbering: {
    operationClass: 'write', source: 'src/handlers/ListHandler.ts',
    rationale: 'Sets paragraph.numberingRestart and paragraph.numberingStartAt.',
    targetMode: 'document-target-required-upstream-defaults-front-document',
  },
  preview_document: {
    operationClass: 'export', source: 'src/handlers/PreviewHandler.ts',
    rationale: 'Exports a page image to a generated temporary filesystem path and returns the bytes.',
    targetMode: 'document-target-required-upstream-defaults-front-document',
  },
});

function nameWords(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word.toLowerCase());
}
function classifyOperation(tool) {
  if (SEMANTIC_REVIEW[tool.name]) return SEMANTIC_REVIEW[tool.name].operationClass;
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

function policyDescription(tool, authorization) {
  const description = String(tool.description ?? '').replace(/^\[FolioWeave: [^\]]+\] /, '');
  const label = authorization === 'enabled-read-only-no-arguments' ? 'read-only' : authorization === 'refused' ? 'refused' : 'pending-approval';
  return `[FolioWeave: ${label}] ${description}`;
}

function sourceDescription(tool) {
  return String(tool.description ?? '').replace(/^\[FolioWeave: [^\]]+\] /, '');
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
      : ['document_listOpen', 'font_list'].includes(tool.name) && operationClass === 'read'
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
      description: policyDescription(tool, authorization),
      inputSchema: tool.inputSchema,
      execution: tool.execution ?? null,
      operationClass,
      targetFields,
      outputPathFields,
      authorization,
      approvalPolicy,
      ...(SEMANTIC_REVIEW[tool.name] ? { semanticReview: { status: 'source-reviewed', ...SEMANTIC_REVIEW[tool.name] } } : { semanticReview: { status: 'unreviewed', rationale: 'Heuristic classification is not handler authorization.' } }),
      targetMode: SEMANTIC_REVIEW[tool.name]?.targetMode ?? (targetFields.length ? 'declared-target-requires-strict-resolution' : operationClass === 'read' ? 'handler-specific-or-front-document-review-required' : 'not-applicable'),
      dispatchTestStatus: tool.name === 'document_listOpen'
        ? 'controlled-read-only-macOS-smoke-only'
        : tool.name === 'font_list'
          ? 'controlled-native-smoke-returned-error-detail-not-retained'
        : 'not-native-dispatched',
      classificationBasis: SEMANTIC_REVIEW[tool.name] ? 'reviewed against pinned upstream handler source' : 'heuristic from tool name, description, and declared schema; handler semantics require review',
    };
  });
  return {
    formatVersion: 1,
    source: { repository: 'https://github.com/nutriandrea/adobe-indesign-mcp', commit: '26b01ad2876cfa00e2cfc88dad575a6c2ef95a78', packageVersion: '1.6.1' },
    catalogCount: inventory.length,
    discoverySha256: createHash('sha256').update(JSON.stringify(tools.map(tool => ({
      name: tool.name,
      description: sourceDescription(tool),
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
