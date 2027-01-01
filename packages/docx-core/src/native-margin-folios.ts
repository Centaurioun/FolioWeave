import { createHash } from 'node:crypto';
import { XMLValidator } from 'fast-xml-parser';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../idml-core/src/index.ts';
import type { editorialCoverage } from './editorial-coverage.ts';
import { findEmptyMarginParts } from './empty-margin-parts.ts';
import { collectAllText, extractDirectText, getChildren, getTagName, type OrderedXmlNode as Node } from './ooxml-traversal.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const PAGE = /^[ \t\r\n]*PAGE(?:[ \t\r\n]+\\\*[ \t\r\n]+MERGEFORMAT)?[ \t\r\n]*$/i;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Coverage = Awaited<ReturnType<typeof editorialCoverage>>;
type Kind = 'header' | 'footer';
type Parts = ReadonlyMap<string, string>;

export interface NativeMarginFolioReplacement {
  part: string;
  kind: Kind;
  relationshipId: string;
  referenceCount: number;
  fieldType: 'simple' | 'complex';
  sourcePartSha256: string;
  replacement: 'template-folio';
}

function attr(node: Node, name: string) {
  return node[':@']?.['@_' + name];
}

function hasOnly(node: Node, ...names: string[]) {
  return Object.keys(node[':@'] ?? {}).every(key => names.includes(key.slice(2)));
}

function content(node: Node) {
  return getChildren(node).filter(child => !(typeof child['#text'] === 'string' && /^[ \t\r\n]*$/.test(child['#text'])));
}

function rootOf(parts: Parts, path: string, name: string) {
  const xml = parts.get(path);
  if (!xml || XMLValidator.validate(xml) !== true) return;
  const roots = parseSafeDocxXml<Node[]>(xml, path).filter(node => getTagName(node) !== '?xml');
  if (roots.length === 1 && getTagName(roots[0]) === name) return roots[0];
}

function hasNoRebinding(node: Node) {
  return attr(node, 'xmlns:w') === undefined && attr(node, 'xmlns:r') === undefined;
}

// Only section properties on the body or a body paragraph are live. Tracked
// section history and sections in nested stories must not supply references.
function sectionNodes(block: Node) {
  if (!hasNoRebinding(block)) return [];
  if (getTagName(block) !== 'w:p') return [block];
  return content(block).filter(n => getTagName(n) === 'w:pPr' && hasNoRebinding(n)).flatMap(content);
}

function documentSections(parts: Parts) {
  const doc = rootOf(parts, 'word/document.xml', 'w:document');
  if (!doc || attr(doc, 'xmlns:w') !== WORD) return [];
  if (attr(doc, 'xmlns:r') !== REL) return [];
  const bodies = content(doc).filter(n => getTagName(n) === 'w:body');
  if (bodies.length !== 1 || !hasNoRebinding(bodies[0])) return [];
  return content(bodies[0]).flatMap(sectionNodes).filter(n => getTagName(n) === 'w:sectPr' && hasNoRebinding(n));
}

const sectionSlots = new Set(['first', 'even', 'default']);
const marginReferences = new Set(['w:headerReference', 'w:footerReference']);

function indexSection(section: Node, refs: Map<string, number>) {
  const seen = new Set<string>();
  for (const ref of content(section)) {
    const tag = getTagName(ref);
    if (!marginReferences.has(tag ?? '')) continue;
    if (!hasOnly(ref, 'w:type', 'r:id') || getChildren(ref).length) return false;
    const type = attr(ref, 'w:type') ?? '', id = attr(ref, 'r:id');
    if (!id || !sectionSlots.has(type)) return false;
    if (seen.has(tag + type)) return false;
    seen.add(tag + type);
    const key = tag + '/' + id;
    refs.set(key, (refs.get(key) ?? 0) + 1);
  }
  return true;
}

function relationshipTargets(links: Node[]) {
  const targets = new Map<string, number>();
  const ids = new Set<string>();
  for (const link of links) {
    const id = attr(link, 'Id'), target = attr(link, 'Target');
    if (!id || ids.has(id)) return;
    ids.add(id);
    if (target) targets.set(target, (targets.get(target) ?? 0) + 1);
  }
  return targets;
}

function marginRelationship(link: Node) {
  if (getTagName(link) !== 'Relationship' || getChildren(link).length) return;
  if (!hasOnly(link, 'Id', 'Type', 'Target')) return;
  const id = attr(link, 'Id'), target = attr(link, 'Target') ?? '';
  if (!id) return;
  const kind = /^(header|footer)\d+\.xml$/.exec(target)?.[1] as Kind | undefined;
  if (kind && attr(link, 'Type') === REL + '/' + kind) return { id, target, kind };
}

function marginIndex(parts: Parts) {
  const root = rootOf(parts, 'word/_rels/document.xml.rels', 'Relationships');
  if (!root || attr(root, 'xmlns') !== PACKAGE_REL) return;
  const links = content(root);
  const targets = relationshipTargets(links);
  if (!targets) return;
  const refs = new Map<string, number>();
  if (!documentSections(parts).every(section => indexSection(section, refs))) return;
  const empty = refs.size > 1 ? findEmptyMarginParts(parts) : new Set<string>();
  return { links, targets, refs, empty };
}

function marginLinks(parts: Parts) {
  const index = marginIndex(parts);
  if (!index) return [];
  const { links, targets, refs, empty } = index;
  const rows = [];
  for (const link of links) {
    const row = marginRelationship(link);
    if (!row || empty.has(row.id)) continue;
    const { id, target, kind } = row;
    if (targets.get(target) !== 1 || parts.has('word/_rels/' + target + '.rels')) continue;
    const referenceCount = refs.get('w:' + kind + 'Reference/' + id);
    if (referenceCount) rows.push({ part: 'word/' + target, kind, relationshipId: id, referenceCount });
  }
  return rows;
}

function hiddenOrNumbered(node: Node): boolean {
  return /:(?:vanish|webHidden|specVanish|numPr)$/.test(getTagName(node) ?? '') ||
    getChildren(node).some(hiddenOrNumbered);
}

function visibleStyle(styles: ReadonlyMap<string, Node>, id: string): boolean {
  const seen = new Set<string>();
  while (id) {
    if (seen.size >= 64 || seen.has(id)) return false;
    const style = styles.get(id);
    if (!style || hiddenOrNumbered(style)) return false;
    seen.add(id);
    const bases = content(style).filter(node => getTagName(node) === 'w:basedOn');
    if (bases.length > 1) return false;
    id = bases.length ? attr(bases[0], 'w:val') ?? '' : '';
  }
  return true;
}

function indexStyles(root: Node) {
  const styles = new Map<string, Node>();
  const defaults: string[] = [];
  for (const node of content(root)) {
    if (getTagName(node) === 'w:docDefaults' && hiddenOrNumbered(node)) return;
    if (getTagName(node) !== 'w:style') continue;
    const id = attr(node, 'w:styleId');
    if (!id || styles.has(id)) return;
    styles.set(id, node);
    if (['1', 'true', 'on'].includes(attr(node, 'w:default') ?? '')) defaults.push(id);
  }
  return { styles, defaults };
}

function styleGuard(parts: Parts): Visible {
  if (!parts.has('word/styles.xml')) return () => true;
  const root = rootOf(parts, 'word/styles.xml', 'w:styles');
  if (!root || attr(root, 'xmlns:w') !== WORD) return () => false;
  const index = indexStyles(root);
  if (!index) return () => false;
  const visible = (id: string) => visibleStyle(index.styles, id);
  return index.defaults.every(visible) ? visible : () => false;
}

type Visible = (style: string) => boolean;
const runProperties = {
  style: 'w:rStyle',
  allowed: new Set(['w:rFonts', 'w:lang', 'w:sz', 'w:szCs', 'w:b', 'w:i', 'w:bCs', 'w:iCs', 'w:spacing']),
};
const paragraphProperties = { style: 'w:pStyle', allowed: new Set(['w:spacing', 'w:jc', 'w:ind']) };

function visibleStyleReference(prop: Node, visible: Visible) {
  const id = attr(prop, 'w:val');
  if (!id || !hasOnly(prop, 'w:val')) return false;
  return visible(id);
}

function presentation(node: Node, visible: Visible): boolean {
  if (!hasOnly(node)) return false;
  const paragraph = getTagName(node) === 'w:pPr';
  const { allowed, style } = paragraph ? paragraphProperties : runProperties;
  return content(node).every(prop => {
    if (!hasNoRebinding(prop)) return false;
    const tag = getTagName(prop) ?? '';
    if (paragraph && tag === 'w:rPr') return presentation(prop, visible);
    if (content(prop).length) return false;
    return tag === style ? visibleStyleReference(prop, visible) : allowed.has(tag);
  });
}

function afterProperties(node: Node, propertyTag: 'w:pPr' | 'w:rPr', visible: Visible) {
  const nodes = content(node);
  if (!nodes.length || getTagName(nodes[0]) !== propertyTag) return nodes;
  if (presentation(nodes[0], visible)) return nodes.slice(1);
}

function runTokens(runs: Node[], visible: Visible) {
  const tokens: Node[] = [];
  for (const run of runs) {
    if (getTagName(run) !== 'w:r' || !hasOnly(run, 'w:rsidR', 'w:rsidRPr')) return;
    const children = afterProperties(run, 'w:rPr', visible);
    if (!children?.length) return;
    for (const child of children) tokens.push(child);
  }
  return tokens;
}

function plainText(node: Node, tag: string) {
  if (getTagName(node) !== tag || !hasOnly(node, 'xml:space')) return;
  if (getChildren(node).some(n => !('#text' in n))) return;
  return extractDirectText(getChildren(node));
}

function cachedNumber(tokens: Node[]) {
  return tokens.length === 0 || (tokens.length === 1 && /^[0-9]{1,9}$/.test(plainText(tokens[0], 'w:t') ?? ''));
}

function boundary(node: Node | undefined, value: string) {
  return node && getTagName(node) === 'w:fldChar' && hasOnly(node, 'w:fldCharType') &&
    attr(node, 'w:fldCharType') === value && !getChildren(node).length;
}

function simpleField(field: Node, visible: Visible) {
  if (!hasOnly(field, 'w:instr') || !PAGE.test(attr(field, 'w:instr') ?? '')) return;
  const tokens = runTokens(content(field), visible);
  if (tokens && cachedNumber(tokens)) return { fieldType: 'simple' as const, instructions: 0, boundaries: 0 };
}

function pageInstructionLength(tokens: Node[]) {
  const instructions: string[] = [];
  for (const token of tokens) {
    const text = plainText(token, 'w:instrText');
    if (text === undefined) break;
    instructions.push(text);
  }
  return PAGE.test(instructions.join('')) ? instructions.length : 0;
}

function complexField(tokens: Node[]) {
  if (!boundary(tokens.shift(), 'begin') || !boundary(tokens.pop(), 'end')) return;
  const instructions = pageInstructionLength(tokens);
  if (!instructions) return;
  const remaining = tokens.slice(instructions);
  const separated = remaining.length > 0;
  if (separated && !boundary(remaining.shift(), 'separate')) return;
  if (!cachedNumber(remaining)) return;
  return { fieldType: 'complex' as const, instructions, boundaries: separated ? 3 : 2 };
}

function readField(paragraph: Node, visible: Visible) {
  if (getTagName(paragraph) !== 'w:p' || !hasOnly(paragraph, 'w:rsidR', 'w:rsidRPr', 'w:rsidRDefault',
    'w:rsidP', 'w14:paraId', 'w14:textId')) return;
  const nodes = afterProperties(paragraph, 'w:pPr', visible);
  if (!nodes) return;
  if (nodes.length === 1 && getTagName(nodes[0]) === 'w:fldSimple') return simpleField(nodes[0], visible);
  const tokens = runTokens(nodes, visible);
  if (tokens) return complexField(tokens);
}

type MarginLink = ReturnType<typeof marginLinks>[number];

function marginRoot(parts: Parts, link: MarginLink) {
  // Comments disappear in the ordered parser, so keep these parts for review.
  if (parts.get(link.part)?.includes('<!--')) return;
  const root = rootOf(parts, link.part, link.kind === 'header' ? 'w:hdr' : 'w:ftr');
  if (!root || attr(root, 'xmlns:w') !== WORD) return;
  if (Object.keys(root[':@'] ?? {}).some(key => !key.startsWith('@_xmlns:') && key !== '@_mc:Ignorable')) return;
  return root;
}

function readMargin(parts: Parts, link: MarginLink, visible: Visible) {
  const root = marginRoot(parts, link);
  if (!root) return;
  const paragraphs = content(root);
  if (paragraphs.length !== 1) return;
  const field = readField(paragraphs[0], visible);
  if (field) return { ...link, ...field, fragment: collectAllText([root]) + '\n' };
}

type MarginField = NonNullable<ReturnType<typeof readMargin>>;
type Finding = Coverage['findings'][number];

// A missing or divergent capture of cached digits and the paragraph terminator
// must never authorize a replacement.
function matchesFragments(fields: MarginField[], kind: Kind, coverage: Coverage) {
  const fragments = coverage.reviewFragments.filter(row => row.part === kind);
  if (fragments.length !== fields.length) return false;
  if (fragments.some(row => row.kind !== 'separate_story' || row.position !== null)) return false;
  const captured = fragments.map(row => row.text).sort();
  return fields.map(row => row.fragment).sort().every((text, i) => text === captured[i]);
}

function belongsToMargin(row: Finding, kind: Kind) {
  return row.part === kind || (row.part === 'body' && row.kind === kind + '_reference');
}

function matchesLocation(row: Finding, kind: Kind) {
  if (row.part === 'body') return row.kind === kind + '_reference';
  return row.positions.length === 0 && row.kind !== kind + '_reference';
}

function expectedCounts(fields: MarginField[], kind: Kind) {
  return new Map<string, number>([
    ['separate_story', fields.length],
    ['field', fields.filter(row => row.fieldType === 'simple').length],
    ['field_instruction', fields.reduce((n, row) => n + row.instructions, 0)],
    ['field_boundary', fields.reduce((n, row) => n + row.boundaries, 0)],
    [kind + '_reference', fields.reduce((n, row) => n + row.referenceCount, 0)],
  ]);
}

// The ordinary scanner aggregates auxiliary stories by kind. Exclude a group only
// when every reference, story and field event matches. Never consume a body field.
function matchesCoverage(fields: MarginField[], kind: Kind, coverage: Coverage) {
  if (!matchesFragments(fields, kind, coverage)) return false;
  const expected = expectedCounts(fields, kind);
  for (const row of coverage.findings) {
    if (!belongsToMargin(row, kind)) continue;
    if (!matchesLocation(row, kind)) return false;
    if (row.count <= 0 || row.count !== expected.get(row.kind)) return false;
    expected.delete(row.kind);
  }
  return [...expected.values()].every(count => count === 0);
}

interface MarginSource {
  parts: Parts;
  links: MarginLink[];
  visible: Visible;
}

function verifiedGroup(source: MarginSource, kind: Kind, coverage: Coverage) {
  const { parts, links, visible } = source;
  const fields: MarginField[] = [];
  for (const link of links) {
    if (link.kind !== kind) continue;
    const field = readMargin(parts, link, visible);
    if (!field) return;
    fields.push(field);
  }
  if (fields.length && matchesCoverage(fields, kind, coverage)) return fields;
}

/** Used only for a native template that provides its own folios. Retain the original source report. */
export async function resolveNativeMarginFolios(bytes: Buffer, coverage: Coverage) {
  if (sha256(bytes) !== coverage.sourceSha256) throw new Error('SOURCE_BYTES_CHANGED');
  const replacements: NativeMarginFolioReplacement[] = [];
  let findings = coverage.findings;
  if (!findings.some(row => row.part === 'body' && ['header_reference', 'footer_reference'].includes(row.kind))) {
    return { replacements, findings };
  }
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX', maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120,
  });
  const parts = scanArchiveXmlEntries(entries);
  const source = { parts, links: marginLinks(parts), visible: styleGuard(parts) };
  for (const kind of ['header', 'footer'] as const) {
    const fields = verifiedGroup(source, kind, coverage);
    if (!fields) continue;
    for (const { instructions, boundaries, fragment, ...row } of fields) {
      replacements.push({ ...row, sourcePartSha256: sha256(entries.get(row.part)!.buffer), replacement: 'template-folio' });
    }
    findings = findings.filter(row => !belongsToMargin(row, kind));
  }
  return { replacements, findings };
}
