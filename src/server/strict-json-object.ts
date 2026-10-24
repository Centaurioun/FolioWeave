/** Parse a small JSON object while refusing duplicate keys and excessive nesting. */
export function parseUniqueJsonObject(bytes: Buffer, options: { maxBytes?: number; maxDepth?: number; maxNodes?: number } = {}): Record<string, unknown> {
  const maxBytes = options.maxBytes ?? 16 * 1024;
  const maxDepth = options.maxDepth ?? 24;
  const maxNodes = options.maxNodes ?? 2048;
  if (bytes.length < 1 || bytes.length > maxBytes) throw new Error('JSON body is empty or exceeds its byte limit');
  const source = bytes.toString('utf8');
  if (!Buffer.from(source, 'utf8').equals(bytes)) throw new Error('JSON body is not valid UTF-8');
  let cursor = 0;
  let nodes = 0;

  const whitespace = (): void => { while (cursor < source.length && /[\t\n\r ]/.test(source[cursor]!)) cursor += 1; };
  const parseString = (): string => {
    const start = cursor;
    if (source[cursor] !== '"') throw new Error('JSON string expected');
    cursor += 1;
    while (cursor < source.length) {
      const char = source[cursor]!;
      if (char === '"') {
        cursor += 1;
        return JSON.parse(source.slice(start, cursor)) as string;
      }
      if (char === '\\') {
        cursor += 1;
        if (cursor >= source.length) throw new Error('Incomplete JSON escape');
        if (source[cursor] === 'u') {
          const digits = source.slice(cursor + 1, cursor + 5);
          if (!/^[a-f0-9]{4}$/i.test(digits)) throw new Error('Invalid JSON unicode escape');
          cursor += 5;
          continue;
        }
        if (!/^["\\/bfnrt]$/.test(source[cursor]!)) throw new Error('Invalid JSON escape');
        cursor += 1;
        continue;
      }
      if (char.charCodeAt(0) < 0x20) throw new Error('Unescaped control character in JSON string');
      cursor += 1;
    }
    throw new Error('Unterminated JSON string');
  };

  const value = (depth: number): unknown => {
    whitespace();
    nodes += 1;
    if (nodes > maxNodes || depth > maxDepth) throw new Error('JSON structure exceeds parser limits');
    const char = source[cursor];
    if (char === '"') return parseString();
    if (char === '{') {
      cursor += 1;
      whitespace();
      const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const keys = new Set<string>();
      if (source[cursor] === '}') { cursor += 1; return object; }
      while (cursor < source.length) {
        whitespace();
        const key = parseString();
        if (keys.has(key)) throw new Error('Duplicate JSON object key');
        keys.add(key);
        whitespace();
        if (source[cursor] !== ':') throw new Error('Missing JSON object colon');
        cursor += 1;
        const child = value(depth + 1);
        Object.defineProperty(object, key, { value: child, enumerable: true, configurable: false, writable: false });
        whitespace();
        if (source[cursor] === '}') { cursor += 1; return object; }
        if (source[cursor] !== ',') throw new Error('Missing JSON object separator');
        cursor += 1;
      }
      throw new Error('Unterminated JSON object');
    }
    if (char === '[') {
      cursor += 1;
      whitespace();
      const array: unknown[] = [];
      if (source[cursor] === ']') { cursor += 1; return array; }
      while (cursor < source.length) {
        array.push(value(depth + 1));
        whitespace();
        if (source[cursor] === ']') { cursor += 1; return array; }
        if (source[cursor] !== ',') throw new Error('Missing JSON array separator');
        cursor += 1;
      }
      throw new Error('Unterminated JSON array');
    }
    const remaining = source.slice(cursor);
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(remaining)?.[0];
    if (number) { cursor += number.length; return JSON.parse(number) as number; }
    for (const [token, parsed] of [['true', true], ['false', false], ['null', null]] as const) {
      if (remaining.startsWith(token)) { cursor += token.length; return parsed; }
    }
    throw new Error('Invalid JSON value');
  };

  whitespace();
  const result = value(0);
  whitespace();
  if (cursor !== source.length || result === null || typeof result !== 'object' || Array.isArray(result)) throw new Error('JSON root must be one object without trailing data');
  return result as Record<string, unknown>;
}

export function isLoopbackHostAndOrigin(host: string | undefined, origin: string | undefined): boolean {
  if (!host) return false;
  let hostUrl: URL;
  try { hostUrl = new URL(`http://${host}`); } catch { return false; }
  if (hostUrl.username || hostUrl.password || hostUrl.pathname !== '/' || hostUrl.search || hostUrl.hash ||
      hostUrl.hostname !== '127.0.0.1' || !hostUrl.port) return false;
  if (origin === undefined) return true;
  try {
    const originUrl = new URL(origin);
    return originUrl.protocol === 'http:' && originUrl.hostname === '127.0.0.1' && originUrl.host.toLowerCase() === hostUrl.host.toLowerCase() &&
      originUrl.username === '' && originUrl.password === '' && originUrl.pathname === '/' && !originUrl.search && !originUrl.hash;
  } catch { return false; }
}
