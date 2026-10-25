export const UPSTREAM_COMMIT = '26b01ad2876cfa00e2cfc88dad575a6c2ef95a78';
export const UPSTREAM_VERSION = '1.6.1';
export const EXPECTED_INDESIGN_BUNDLE_VERSION = '21.6.0.57';
export const UPSTREAM_ENTRY_SHA256 = '08e34fa0c907e8595cceadf50b6689d76a873d3c8f63af0b6f1e16a3371491bd';
export const UPSTREAM_BRIDGE_BUILD_SHA256 = 'd763206aedab0c4dc4a4d89eb8507a8aa353b10f5b405affff5ab7b5033cb5ff';
export const UPSTREAM_BRIDGE_PATCHED_SHA256 = 'b55473e650828b245bcdd3022f0b81516302807ce7c4d38180e413de7fb59237';
export const UPSTREAM_LIST_OPEN_WRAPPED_SHA256 = '88e9c4ec5fa057d75c6618f33632b55cd2e61e27d8df3ca615a133ec47602d00';
export const UPSTREAM_FONT_LIST_WRAPPED_SHA256 = 'ab27149afdeda1405c72e2e06fdc633b9fa6c29235d65bd5b30de8253ac52697';
export const UPSTREAM_FONT_LIST_HANDLER_SHA256 = '7e6ef22bae904e3006938cdec818c51696bf7d4f091304b299d5834eb5a30813';
export const UPSTREAM_READ_ONLY_SCRIPT_SHA256S = Object.freeze([
  UPSTREAM_LIST_OPEN_WRAPPED_SHA256,
  UPSTREAM_FONT_LIST_WRAPPED_SHA256,
]);
export const UPSTREAM_LIST_OPEN_COMPONENTS = Object.freeze({
  'dist/handlers/DocumentHandler.js': '18eb35d09310fa2b39ad6695f9ee867850d82ed1361bfb0a266fe8f6080eb25a',
  'dist/bridge/wrapExtendScript.js': '72770abd7625c6cd000ec846692cf5f1e5d9d5940039d8114c2db8a72cf01218',
  'dist/bridge/extendScriptHelpers.js': 'decaa78338c976cbbb5a765e60cabef0044ea0fd616724e73c9fc74df4cc2b96',
  'dist/bridge/jsonPolyfill.js': '5042ed13901f95f83a5fa149aa5d8de3ec3de5e3009eb6e3ded372fb88608906',
  'dist/utils/stringUtils.js': '67b9c81eef7f6d4c1fe31af1e8e410f23650599d66db01d3ed639a81f2dac8cd',
});

export function validateGatewayConfig(config) {
  return config?.bridge?.host === '127.0.0.1' &&
    config.bridge.port === 8120 &&
    Number.isInteger(config.bridge.maxPayload) && config.bridge.maxPayload > 0 && config.bridge.maxPayload <= 1048576 &&
    Number.isInteger(config.bridge.timeout) && config.bridge.timeout > 0 && config.bridge.timeout <= 30000 &&
    config.httpBridge?.enabled === false &&
    config.server?.transport === 'stdio' &&
    config.comBridge?.enabled === false;
}
const ALLOWED_READ = new Set(['document_listOpen', 'font_list']);
const dangerous = /(?:^script_run$|^export_executeScript$|(?:^|_)(?:runScript|executeScript|rawScript|evalScript)(?:$|_))/i;
function obj(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function classify(name) {
  if (typeof name !== 'string' || !name || name.length > 128) return 'refused';
  if (dangerous.test(name)) return 'refused';
  return ALLOWED_READ.has(name) ? 'read-only' : 'pending-approval';
}
export function gate(message, { nativePending = false } = {}) {
  if (!obj(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return 'drop';
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  if (['initialize','ping','tools/list'].includes(message.method)) return hasId ? 'forward' : 'drop';
  if (message.method === 'notifications/initialized') return hasId ? 'drop' : 'forward';
  if (!hasId) return 'drop';
  if (message.method !== 'tools/call') return 'refuse';
  if (nativePending === true) return 'refuse';
  const p = message.params;
  if (!obj(p) || classify(p.name) !== 'read-only' ||
      Object.keys(p).some(key => key !== 'name' && key !== 'arguments')) return 'refuse';
  if (p.arguments !== undefined && (!obj(p.arguments) || Object.keys(p.arguments).length !== 0)) return 'refuse';
  return 'forward';
}
export function refusal(id) {
  return { jsonrpc:'2.0', id, error:{code:-32001,message:'FolioWeave denied tool execution; no approved native capability. No Adobe command dispatched.'} };
}
export function labelTools(response) {
  if (!obj(response?.result) || !Array.isArray(response.result.tools)) return response;
  return {...response,result:{...response.result,tools:response.result.tools.map(tool =>
    obj(tool) && typeof tool.name === 'string'
      ? {...tool,description:'[FolioWeave: ' + classify(tool.name) + '] ' + String(tool.description ?? '')}
      : tool)}};
}
