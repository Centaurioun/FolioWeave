export const UPSTREAM_COMMIT = '26b01ad2876cfa00e2cfc88dad575a6c2ef95a78';
export const UPSTREAM_VERSION = '1.6.1';
const ALLOWED_READ = new Set(['document_listOpen']);
const dangerous = /(?:^script_run$|^export_executeScript$|(?:^|_)(?:runScript|executeScript|rawScript|evalScript)(?:$|_))/i;
function obj(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function classify(name) {
  if (typeof name !== 'string' || !name || name.length > 128) return 'refused';
  if (dangerous.test(name)) return 'refused';
  return ALLOWED_READ.has(name) ? 'read-only' : 'pending-approval';
}
export function gate(message) {
  if (!obj(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return 'drop';
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  if (['initialize','ping','tools/list'].includes(message.method)) return hasId ? 'forward' : 'drop';
  if (message.method === 'notifications/initialized') return hasId ? 'drop' : 'forward';
  if (!hasId) return 'drop';
  if (message.method !== 'tools/call') return 'refuse';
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
