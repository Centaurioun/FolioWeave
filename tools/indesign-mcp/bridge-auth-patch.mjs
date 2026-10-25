export const BRIDGE_AUTH_MARKER = 'FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN';

function replacePatternOnce(source, pattern, replacement) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new Error('pinned upstream bridge shape mismatch');
  return source.replace(pattern, replacement);
}

export function applyBridgeAuthenticationPatch(source) {
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error('pinned upstream bridge shape mismatch');
  }
  if (source.includes(BRIDGE_AUTH_MARKER)) {
    const intact = source.includes('verifyClient: (info, done) => {') &&
      source.includes("done(false, 401, 'Unauthorized bridge client')") &&
      source.includes("done(false, 409, 'Bridge client slot is occupied')") &&
      source.includes('this.authorizedClientReserved = true;') &&
      source.includes('this.authorizedClientReserved = false;');
    if (!intact) throw new Error('pinned upstream bridge shape mismatch');
    return source;
  }

  let output = replacePatternOnce(source, /^([ \t]*)connections = new Set\(\);$/gm,
    `$1connections = new Set();\n$1authorizedClientReserved = false; // ${BRIDGE_AUTH_MARKER}`);

  output = replacePatternOnce(output,
    /^([ \t]*)maxPayload: this\.options\.maxPayload,\n([ \t]*)\}\);$/gm,
    (_match, optionIndent, closeIndent) => `${optionIndent}maxPayload: this.options.maxPayload,\n${optionIndent}verifyClient: (info, done) => {\n${optionIndent}    const expected = process.env.${BRIDGE_AUTH_MARKER};\n${optionIndent}    const supplied = info.req.headers.authorization;\n${optionIndent}    if (!expected || supplied !== \`Bearer \${expected}\`) {\n${optionIndent}        done(false, 401, 'Unauthorized bridge client');\n${optionIndent}        return;\n${optionIndent}    }\n${optionIndent}    if (this.authorizedClientReserved) {\n${optionIndent}        done(false, 409, 'Bridge client slot is occupied');\n${optionIndent}        return;\n${optionIndent}    }\n${optionIndent}    this.authorizedClientReserved = true;\n${optionIndent}    done(true);\n${optionIndent}},\n${closeIndent}});`);

  output = replacePatternOnce(output,
    /^([ \t]*)ws\.on\('close', \(\) => \{\n([ \t]*)this\.connections\.delete\(ws\);$/gm,
    (_match, listenerIndent, bodyIndent) => `${listenerIndent}ws.on('close', () => {\n${bodyIndent}this.authorizedClientReserved = false;\n${bodyIndent}this.connections.delete(ws);`);

  return output;
}
