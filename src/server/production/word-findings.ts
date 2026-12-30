import type { ManuscriptIssue, ManuscriptReadiness } from '../../../packages/contracts/src/manuscript-readiness.ts';

const groups = {
  source_unavailable:'source', identity_mismatch:'source', compiler_error:'source', empty_manuscript:'empty',
  paragraph_alignment:'alignment', alternate_content:'alternateContent', table:'tables', note:'notes', media:'images', hyperlink:'links',
  revision:'revisions', field:'fields', paragraph_property:'styles', run_property:'styles',
  unsupported_content:'unsupported', editorial_structure:'structure', review_required:'review',
  header_text:'headers', footer_text:'footers', other_part_text:'otherParts', bookmark:'bookmarks',
  character_style:'styles', blank_paragraph:'spacing',
} as const satisfies Record<ManuscriptIssue,string>;

export function groupWordFindings(report: ManuscriptReadiness) {
  const result = new Map<string, Set<number>>();
  for (const issue of report.issues) {
    const group = groups[issue.code];
    const positions = result.get(group) ?? new Set<number>();
    for (const position of issue.firstSourcePositions) positions.add(position);
    result.set(group,positions);
  }
  return Array.from(result, ([group, positions]) => ({
    group, firstSourcePositions: [...positions].sort((a,b) => a-b).slice(0,5),
  }));
}
