import { XMLValidator } from 'fast-xml-parser';
import { parseSafeDocxXml } from '../../../packages/docx-core/src/safe-xml-parser.ts';
import { getChildren, getTagName, type OrderedXmlNode } from '../../../packages/docx-core/src/ooxml-traversal.ts';
import { MAX_RELS_BYTES, MAX_RELS_ENTRIES, type ParsedImageRelationship } from './types.ts';

const RELS_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const FORBIDDEN_TARGET_CHAR_RE = /[\\?#]/;
const UNSAFE_XML_CONSTRUCT_RE = /<!(?:DOCTYPE|ENTITY|\[CDATA\[)/i;
const RELATIONSHIPS_TAG_RE = /^(?:[\w-]+:)?Relationships$/;
const VALID_TARGET_MODES = new Set(['Internal', 'External']);

export function isExternalTarget(target: string | null | undefined): boolean {
  if (!target) return false;
  const trimmed = target.trim();
  if (URL_SCHEME_RE.test(trimmed)) return true;
  return trimmed.startsWith('//');
}

function hasUnsafePathSyntax(target: string): boolean {
  if (CONTROL_CHAR_RE.test(target)) return true;
  if (ENCODED_TRAVERSAL_RE.test(target)) return true;
  if (isExternalTarget(target)) return true;
  if (target.startsWith('/')) return true;
  return FORBIDDEN_TARGET_CHAR_RE.test(target);
}

function isSafeSegment(part: string): boolean {
  if (part.length === 0) return false;
  if (part === '.') return false;
  return part !== '..';
}

function isWordMediaPrefix(parts: readonly string[]): boolean {
  if (parts.length < 3) return false;
  if (parts[0] !== 'word') return false;
  return parts[1] === 'media';
}

export function isSafeInternalMediaTarget(target: string | null | undefined): target is string {
  if (typeof target !== 'string') return false;
  if (target.length === 0) return false;
  if (hasUnsafePathSyntax(target)) return false;
  const parts = target.split('/');
  if (!isWordMediaPrefix(parts)) return false;
  return parts.every(isSafeSegment);
}

function resolveInternalPackageTarget(sourcePart: string, rawTarget: string): string | null {
  if (!rawTarget) return null;
  if (hasUnsafePathSyntax(rawTarget)) return null;
  const rawParts = rawTarget.split('/');
  if (!rawParts.every(isSafeSegment)) return null;
  const dirParts = sourcePart.split('/').slice(0, -1);
  const resolved = [...dirParts, ...rawParts].join('/');
  return isSafeInternalMediaTarget(resolved) ? resolved : null;
}

export function sourcePartFromPath(sourcePath: string): string | null {
  const match = /^(word\/[^/]+\.xml)(?:\/|$)/.exec(sourcePath);
  return match ? match[1] : null;
}

export function relsPathForSourcePart(sourcePart: string): string {
  const slash = sourcePart.lastIndexOf('/');
  const dir = slash >= 0 ? sourcePart.slice(0, slash) : '';
  const file = slash >= 0 ? sourcePart.slice(slash + 1) : sourcePart;
  return dir ? `${dir}/_rels/${file}.rels` : `_rels/${file}.rels`;
}

function assertValidRelsXmlText(raw: string): void {
  if (raw.includes('\0')) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (UNSAFE_XML_CONSTRUCT_RE.test(raw)) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (XMLValidator.validate(raw) !== true) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
}

function decodeAndParseRelsRoot(relsXml: Buffer, sourcePart: string): OrderedXmlNode {
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(relsXml);
    assertValidRelsXmlText(raw);
    const parsed = parseSafeDocxXml<OrderedXmlNode[]>(raw, relsPathForSourcePart(sourcePart));
    const roots = parsed.filter((node) => getTagName(node) !== '?xml');
    if (roots.length !== 1) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
    const rootName = getTagName(roots[0]) ?? '';
    if (!RELATIONSHIPS_TAG_RE.test(rootName)) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
    return roots[0];
  } catch {
    throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  }
}

function isValidRelsNamespace(prefix: string, namespace: string | undefined): boolean {
  if (prefix && !namespace) return false;
  if (namespace === undefined) return true;
  return namespace === RELS_NAMESPACE;
}

function validateRelationshipsNamespace(root: OrderedXmlNode): { prefix: string; nsAttr: string } {
  const rootName = getTagName(root) ?? '';
  const prefix = rootName.slice(0, -'Relationships'.length);
  const nsAttr = prefix ? `@_xmlns:${prefix.slice(0, -1)}` : '@_xmlns';
  const namespace = root[':@']?.[nsAttr];
  if (!isValidRelsNamespace(prefix, namespace)) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  return { prefix, nsAttr };
}

function isBlankTextNode(node: OrderedXmlNode): boolean {
  if (!('#text' in node)) return false;
  return !String(node['#text']).trim();
}

function assertValidRelationshipAttrs(
  id: string | undefined,
  type: string | undefined,
  rawTarget: string | undefined,
  mode: string,
): asserts id is string {
  if (!id) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (!type) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (!rawTarget) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (!VALID_TARGET_MODES.has(mode)) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
}

function assertValidRelationshipNode(node: OrderedXmlNode, prefix: string, nsAttr: string): void {
  if (getTagName(node) !== `${prefix}Relationship`) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (getChildren(node).length > 0) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  if (node[':@']?.[nsAttr] !== undefined) throw new Error('UNSAFE_MEDIA_RELATIONSHIPS');
}

function parseRelationshipNode(
  node: OrderedXmlNode,
  prefix: string,
  nsAttr: string,
  sourcePart: string,
): ParsedImageRelationship {
  assertValidRelationshipNode(node, prefix, nsAttr);
  const attrs = node[':@'] ?? {};
  const id = attrs['@_Id'];
  const type = attrs['@_Type'];
  const rawTarget = attrs['@_Target'];
  const mode = attrs['@_TargetMode'] ?? 'Internal';
  assertValidRelationshipAttrs(id, type, rawTarget, mode);
  const external = mode === 'External' || isExternalTarget(rawTarget);
  const resolvedTarget = external ? null : resolveInternalPackageTarget(sourcePart, rawTarget);
  return { id, type: type!, rawTarget: rawTarget!, resolvedTarget, external, ambiguous: false };
}

function recordRelationship(
  map: Map<string, ParsedImageRelationship>,
  relationship: ParsedImageRelationship,
): void {
  const existing = map.get(relationship.id);
  if (existing) {
    existing.ambiguous = true;
    return;
  }
  map.set(relationship.id, relationship);
}

export function parseSafeRelsRelationships(
  relsXml: Buffer,
  sourcePart: string,
): Map<string, ParsedImageRelationship> {
  if (relsXml.length > MAX_RELS_BYTES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
  const root = decodeAndParseRelsRoot(relsXml, sourcePart);
  const { prefix, nsAttr } = validateRelationshipsNamespace(root);
  const map = new Map<string, ParsedImageRelationship>();
  let seenRelationships = 0;

  for (const node of getChildren(root)) {
    if (isBlankTextNode(node)) continue;
    seenRelationships += 1;
    if (seenRelationships > MAX_RELS_ENTRIES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
    const rel = parseRelationshipNode(node, prefix, nsAttr, sourcePart);
    recordRelationship(map, rel);
  }
  return map;
}
