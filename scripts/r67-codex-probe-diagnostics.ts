// The R67 probe retains the strict, bounded R66 public receipt and private journal.
export * from './r66-codex-probe-diagnostics.ts';
import { createProbeJournal as createPrivateJournal, type ProbeJournal } from './r66-codex-probe-diagnostics.ts';

const issuedJournals = new WeakSet<ProbeJournal>();

/** Only journals created by this module may authorize a process gate. */
export function createProbeJournal(root: string, runId: string): ProbeJournal {
  const journal = Object.freeze(createPrivateJournal(root, runId));
  issuedJournals.add(journal);
  return journal;
}

export function consumeProbeJournal(journal: ProbeJournal, root: string, runId: string): void {
  if (!journal || !issuedJournals.delete(journal) || journal.root !== root || journal.runId !== runId) {
    throw new Error('R67_INVALID_PROBE_JOURNAL');
  }
}

import { z } from 'zod';
import { ProbeStageSchema, ProbeCodeSchema } from './r66-codex-probe-diagnostics.ts';
import type { R67StartupStatusContractDecision } from './r67-codex-protocol-contract.ts';
const R68ContractDiagnosticSchema = z.object({
  classification:z.enum(['INVALID_PROTOCOL_SHAPE','VALID_PROTOCOL_POLICY_DENIED','VALID_PROTOCOL_POLICY_ALLOWED']),
  field:z.enum(['status','serverName','installationId','environmentId','none','unknown','envelope']),
  reason:z.enum(['none','missing','type','nullability','enum','length','policy_state','unexpected_field','invalid_envelope']),
  unknownFieldCount:z.number().int().min(0).max(32),
}).strict();

// Literal method names from the pinned Codex 0.180.0-alpha.5.1 generated
// ServerNotification and ServerRequest unions. Never append peer values.
export const R67KnownServerMethods = [
  'error',
  'thread/started',
  'thread/status/changed',
  'thread/readState/changed',
  'thread/archived',
  'thread/deleted',
  'thread/unarchived',
  'thread/closed',
  'thread/reverted',
  'skills/changed',
  'thread/name/updated',
  'thread/section/changed',
  'thread/attachment/updated',
  'thread/goal/updated',
  'thread/prediction/updated',
  'thread/goal/cleared',
  'thread/queue/changed',
  'project/changed',
  'thread/project/updated',
  'thread/environment/connected',
  'thread/environment/disconnected',
  'thread/settings/updated',
  'thread/tokenUsage/updated',
  'thread/sample/textDelta',
  'turn/started',
  'hook/started',
  'turn/completed',
  'hook/completed',
  'turn/diff/updated',
  'turn/plan/updated',
  'item/started',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'autoApprovalReview/strictReviewRequired',
  'item/completed',
  'rawResponseItem/completed',
  'rawResponse/completed',
  'item/agentMessage/delta',
  'item/plan/delta',
  'command/exec/outputDelta',
  'process/outputDelta',
  'thread/search/partial',
  'process/exited',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'serverRequest/resolved',
  'item/mcpToolCall/progress',
  'mcpServer/oauthLogin/completed',
  'mcpServer/startupStatus/updated',
  'mcpServer/event/stream/notification',
  'account/updated',
  'account/gatewayOAuth/changed',
  'account/rateLimits/updated',
  'app/list/updated',
  'remoteControl/status/changed',
  'externalAgentConfig/import/progress',
  'externalAgentConfig/import/completed',
  'fs/changed',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'thread/compacted',
  'model/rerouted',
  'model/verification',
  'modelProvider/authRecoveryStarted',
  'modelProvider/authRecoveryCompleted',
  'turn/moderationMetadata',
  'model/safetyBuffering/updated',
  'warning',
  'guardianWarning',
  'deprecationNotice',
  'configWarning',
  'fuzzyFileSearch/sessionUpdated',
  'fuzzyFileSearch/sessionCompleted',
  'thread/realtime/started',
  'thread/realtime/itemAdded',
  'thread/realtime/item/started',
  'thread/realtime/item/transcript/delta',
  'thread/realtime/item/completed',
  'thread/realtime/transcript/delta',
  'thread/realtime/transcript/done',
  'thread/realtime/outputAudio/delta',
  'thread/realtime/sdp',
  'thread/realtime/error',
  'thread/realtime/closed',
  'windows/worldWritableWarning',
  'windowsSandbox/setupCompleted',
  'account/login/completed',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'item/permissions/requestApproval',
  'item/tool/call',
  'account/chatgptAuthTokens/refresh',
  'attestation/generate',
  'applyPatchApproval',
  'execCommandApproval',
] as const;
export const R67DiagnosticMethodSchema = z.enum(['NONE','UNKNOWN', ...R67KnownServerMethods]);
export const R67DiagnosticSchema = z.object({
  stage: ProbeStageSchema,
  category: z.union([ProbeCodeSchema,z.literal('startup_status_diagnostic')]),
  messageClass: z.enum(['none','notification','server_request','response','invalid']),
  method: R67DiagnosticMethodSchema,
  lifecycle: z.enum(['none','thread_started','thread_status_changed','remote_control_status_changed','startup_status_updated']),
  allowedInLifecycle: z.boolean(),
  parameterShape: z.enum(['missing','object','array','null','scalar']),
  validation: z.enum(['unknown_method','disallowed','invalid_params','identity_mismatch','invalid_envelope','invalid_encoding','limit','diagnostic_only','other']),
  encodedBytes: z.number().int().min(0).max(1024 * 1024),
  correlation: z.enum(['none','matched','mismatched','unusable']),
  requestId: z.number().int().min(1).max(9).nullable(),
  contract: R68ContractDiagnosticSchema.optional(),
  startupStatus: z.object({
    classification:z.enum(['INVALID_PROTOCOL_SHAPE','VALID_PROTOCOL_POLICY_DENIED','VALID_PROTOCOL_POLICY_ALLOWED']),
    field:z.enum(['name','threadId','environmentId','status','durationMs','error','failureReason','envelope','unknown','lifecycle','none']),
    reason:z.enum(['none','missing','type','nullability','enum','integer','minimum','uint64','precision_uncertain','source_projection_mismatch','unexpected_field','length','identity_mismatch','lifecycle','invalid_envelope']),
    unknownFieldCount:z.number().int().min(0).max(32),
    durationEvidence:z.object({
      sourceToken:z.enum(['available','unavailable']),
      parsedRepresentation:z.enum(['not_numeric','finite_safe_integer','finite_unsafe_integer','finite_non_integer','positive_infinity','negative_infinity']),
      sourceStructural:z.enum(['not_applicable','valid','invalid','uncertain']),
      sourceStructuralReason:z.enum(['none','integer','minimum','precision_uncertain']),
      customFormatAssertion:z.literal('unspecified'),
      localPolicy:z.enum(['not_applicable','allow','deny']),
    }).strict(),
    sourceTypescript:z.object({
      classification:z.enum(['SOURCE_SHAPE_VALID','SOURCE_SHAPE_INVALID']),
      fields:z.object({name:z.enum(['absent','null','valid','invalid']),threadId:z.enum(['absent','null','valid','invalid']),environmentId:z.enum(['absent','null','valid','invalid']),status:z.enum(['absent','null','valid','invalid']),durationMs:z.enum(['absent','null','valid','invalid']),error:z.enum(['absent','null','valid','invalid']),failureReason:z.enum(['absent','null','valid','invalid'])}).strict(),
      field:z.enum(['name','threadId','environmentId','status','durationMs','error','failureReason','envelope','unknown','lifecycle','none']),
      reason:z.enum(['none','missing','type','nullability','enum','integer','minimum','uint64','precision']),
      additionalFieldCount:z.number().int().min(0).max(32),
    }).strict(),
    sourceJsonSchema:z.object({
      classification:z.enum(['SOURCE_SHAPE_VALID','SOURCE_SHAPE_INVALID','SOURCE_PRECISION_UNCERTAIN']),
      fields:z.object({name:z.enum(['absent','null','valid','invalid']),threadId:z.enum(['absent','null','valid','invalid']),environmentId:z.enum(['absent','null','valid','invalid']),status:z.enum(['absent','null','valid','invalid']),durationMs:z.enum(['absent','null','valid','invalid','uncertain']),error:z.enum(['absent','null','valid','invalid']),failureReason:z.enum(['absent','null','valid','invalid'])}).strict(),
      field:z.enum(['name','threadId','environmentId','status','durationMs','error','failureReason','envelope','unknown','lifecycle','none']),
      reason:z.enum(['none','missing','type','nullability','enum','integer','minimum','uint64','precision']),
      additionalFieldCount:z.number().int().min(0).max(32),
    }).strict(),
  }).strict().optional(),
}).strict();
export type R67Diagnostic = z.infer<typeof R67DiagnosticSchema>;
export type R67DiagnosticMethod = z.infer<typeof R67DiagnosticMethodSchema>;
export type R67StartupStatusDiagnostic = R67StartupStatusContractDecision;
const knownMethods = new Set<string>(R67KnownServerMethods);
export function classifyR67Method(value: unknown): R67DiagnosticMethod {
  return typeof value === 'string' && knownMethods.has(value) ? value as R67DiagnosticMethod : 'UNKNOWN';
}
