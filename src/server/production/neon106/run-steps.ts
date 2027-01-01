// Step order is shared by CLI and ledger schemas. Keep this module independent of storage and repository initialization.
export const PROPOSAL_RUN_STEPS = ['create_issue', 'bind_stories', 'plan_images', 'compose_idml'] as const;
export const NATIVE_RUN_STEPS = [
  'native_compose',
  'native_reflow',
  'native_image_qc',
  'native_toc_convergence',
  'native_proof_render',
  'three_way_revision',
] as const;
export const RUN_STEPS = [...PROPOSAL_RUN_STEPS, ...NATIVE_RUN_STEPS] as const;

export type ProposalRunStep = (typeof PROPOSAL_RUN_STEPS)[number];
export type NativeRunStep = (typeof NATIVE_RUN_STEPS)[number];
export type RunStep = (typeof RUN_STEPS)[number];

export function isProposalRunStep(step: string): step is ProposalRunStep {
  return (PROPOSAL_RUN_STEPS as readonly string[]).includes(step);
}

export function isNativeRunStep(step: string): step is NativeRunStep {
  return (NATIVE_RUN_STEPS as readonly string[]).includes(step);
}
