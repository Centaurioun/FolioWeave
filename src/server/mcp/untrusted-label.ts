const CONTROL_OR_BIDI_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu;
const WHITESPACE_COLLAPSE = /\s+/g;

/**
 * Strips control, newline, and bidirectional override characters from imported
 * filenames, titles, and labels so untrusted external strings cannot forge
 * multi-line prompt instructions inside MCP/CLI JSON replies.
 */
export function stripControlAndBidiChars(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(CONTROL_OR_BIDI_PATTERN, ' ')
    .replace(WHITESPACE_COLLAPSE, ' ')
    .trim();
}

export function sanitizeUntrustedLabel(
  value: string | null | undefined,
  maxLength = 120,
): string {
  return stripControlAndBidiChars(value).slice(0, Math.max(0, maxLength));
}

export function untrustedLabelField(
  value: string | null | undefined,
  maxLength = 120,
): { untrustedLabel: string } {
  return { untrustedLabel: sanitizeUntrustedLabel(value, maxLength) };
}
