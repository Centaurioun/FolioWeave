export function escapeExtendScriptLineSeparators(serializedJson: string): string {
  return serializedJson.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function escapeExtendScriptString(value: string): string {
  return escapeExtendScriptLineSeparators(JSON.stringify(value));
}
