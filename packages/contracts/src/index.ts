// Compatibility barrel re-exporting all FolioWeave domain contracts.
// New browser components should use `import type` or import runtime helpers from `./browser.ts`.
export { normalizeStyleName, collapseStyleName } from './style-normalization.ts';
export * from './common.ts';
export * from './workspace.ts';
export * from './idml.ts';
export * from './docx.ts';
export * from './design-dna.ts';
export * from './composition.ts';
export * from './issue-plan.ts';
export * from './native-authority.ts';
export * from './native-inspection.ts';
export * from './approval.ts';
