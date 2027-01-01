import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

// Use the project's existing Bun runtime for TOML syntax and semantics. Config
// text is stdin data only. Never print the parser's diagnostic or source lines.
function parseToml(text) {
  if (!text.trim()) return {};
  try {
    const parsed = execFileSync('bun', [
      '--no-install', '--no-env-file', '--eval',
      'process.stdout.write(JSON.stringify(Bun.TOML.parse(await Bun.stdin.text())))',
    ], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(parsed);
  } catch {
    throw new Error('Codex TOML could not be validated. Check the config syntax and Bun on PATH.');
  }
}

function isTable(obj) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj);
}

function readRecord(doc) {
  const servers = doc.mcp_servers;
  if (servers === undefined) return undefined;
  if (!isTable(servers)) throw new Error('Expected a Codex TOML mcp_servers table.');
  const record = servers.folioweave;
  if (record !== undefined && !isTable(record)) throw new Error('Invalid Codex TOML folioweave table.');
  return record;
}

export function extractCodexFolioweaveSection(rawToml) {
  const record = readRecord(parseToml(rawToml));
  return {
    configured: record !== undefined,
    command: record?.command,
    args: record?.args ?? [],
    env: record?.env ?? {},
    ...(record?.enabled === false ? { disabled: true } : {}),
  };
}

// Locate whole table spans while leaving other settings, comments and quoting
// untouched. The parsed remainder is compared before any replacement is saved.
function stringDelimiter(line, index) {
  const ch = line[index];
  return line.startsWith(ch.repeat(3), index) ? ch.repeat(3) : ch;
}

function nextMultilineDelimiter(line, multiline) {
  let quote = multiline;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote[0] === '"' && ch === '\\') i++;
      else if (line.startsWith(quote, i)) {
        i += quote.length - 1;
        quote = '';
      }
    } else if (ch === '#') break;
    else if (ch === '"' || ch === "'") {
      quote = stringDelimiter(line, i);
      i += quote.length - 1;
    }
  }
  return [`'''`, '"""'].includes(quote) ? quote : '';
}

const MANAGED_TABLE = /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:folioweave|"folioweave"|'folioweave')\s*(?:\]|\.)/;

function unrelated(doc) {
  if (readRecord(doc) !== undefined) delete doc.mcp_servers.folioweave;
  if (doc.mcp_servers && !Object.keys(doc.mcp_servers).length) delete doc.mcp_servers;
  return doc;
}

export function removeCodexFolioweaveSections(rawToml) {
  const original = parseToml(rawToml);
  if (!readRecord(original)) return rawToml;
  const kept = [];
  let skipping = false;
  let multiline = '';
  for (const line of rawToml.split(/(?<=\n)/)) {
    const trimmed = line.trimStart();
    if (!multiline && trimmed.startsWith('[')) skipping = MANAGED_TABLE.test(trimmed);
    if (!skipping) kept.push(line);
    multiline = nextMultilineDelimiter(line, multiline);
  }
  const cleaned = kept.join('');
  const next = parseToml(cleaned);
  if (readRecord(next) || !isDeepStrictEqual(unrelated(original), unrelated(next))) {
    throw new Error('Cannot safely isolate FolioWeave in this Codex TOML. Other settings were left unchanged.');
  }
  return cleaned;
}

export function appendCodexSection(cleaned, block, launch, env) {
  const separator = !cleaned || cleaned.endsWith('\n\n') ? '' : cleaned.endsWith('\n') ? '\n' : '\n\n';
  const next = cleaned + separator + block;
  const record = readRecord(parseToml(next));
  if (!isDeepStrictEqual(record, { command: launch.command, args: launch.args, env })) {
    throw new Error('Unexpected Codex TOML launch settings. The config was left unchanged.');
  }
  return next;
}
