import { z } from 'zod';

export const ProbeStageSchema = z.enum(['preflight','process_start','initialize','config','thread','discovery','status','projects','overview','job','denial','shutdown']);
export type ProbeStage = z.infer<typeof ProbeStageSchema>;
export const ProbeCodeSchema = z.enum(['timeout','cancelled','eof','frame_limit','invalid_utf8','invalid_json','invalid_frame','id_mismatch','rpc_error','unexpected_notification','unexpected_request','notification_limit','version_mismatch','config_mismatch','result_mismatch','process_error','preflight_failed','not_quiescent']);
export type ProbeCode = z.infer<typeof ProbeCodeSchema>;
export const ProbeMethodSchema = z.enum(['initialize','config/read','thread/start','mcpServerStatus/list','mcpServer/tool/call']);
export type ProbeMethod = z.infer<typeof ProbeMethodSchema>;
export const stageMethod: Partial<Record<ProbeStage, ProbeMethod>> = {
  initialize:'initialize', config:'config/read', thread:'thread/start', discovery:'mcpServerStatus/list',
  status:'mcpServer/tool/call', projects:'mcpServer/tool/call', overview:'mcpServer/tool/call',
  job:'mcpServer/tool/call', denial:'mcpServer/tool/call',
};
export const ProbeShapeSchema = z.enum(['object','array','null','scalar','unread']);
export const ProbeCleanupSchema = z.enum(['pending','closed','not_quiescent','unobserved']);
export const ProbeSandboxSchema = z.enum(['not_run','passed','failed','not_quiescent']);
export const ProbeSignalSchema = z.enum(['SIGKILL','SIGTERM','SIGINT','other']).nullable();
export const ProbeElapsedSchema = z.number().int().min(0).max(60_000);
export const ProbeRequestIdSchema = z.number().int().min(1).max(9).nullable();
export const ProbeReceiptSchema = z.object({
  runId:z.string().uuid(), stage:ProbeStageSchema, method:ProbeMethodSchema.nullable(),
  lastCompletedStage:ProbeStageSchema.nullable(), responseReceived:z.boolean(),
  requestId:ProbeRequestIdSchema, elapsedMs:ProbeElapsedSchema, responseShape:ProbeShapeSchema,
  cleanup:ProbeCleanupSchema, sandbox:ProbeSandboxSchema,
  exitCode:z.number().int().min(0).max(255).nullable(), signal:ProbeSignalSchema,
}).strict().superRefine((value, ctx) => {
  if (value.method !== (stageMethod[value.stage] ?? null)) ctx.addIssue({code:'custom', message:'method_stage_mismatch'});
});
export const ProbeFailureSchema = z.object({
  stage:ProbeStageSchema, code:ProbeCodeSchema, method:ProbeMethodSchema.nullable(),
  requestId:ProbeRequestIdSchema, elapsedMs:ProbeElapsedSchema,
}).strict().superRefine((value, ctx) => {
  if (value.method !== (stageMethod[value.stage] ?? null)) ctx.addIssue({code:'custom', message:'method_stage_mismatch'});
});
export class ProbeFailure extends Error {
  readonly stage: ProbeStage;
  readonly code: ProbeCode;
  readonly requestId: number | null;
  readonly elapsedMs: number;
  readonly method: ProbeMethod | null;
  constructor(stage: ProbeStage, code: ProbeCode, requestId: number | null, elapsedMs: number) {
    super('R66_PROBE_FAILED');
    this.stage = ProbeStageSchema.parse(stage);
    this.code = ProbeCodeSchema.parse(code);
    this.method = stageMethod[this.stage] ?? null;
    this.requestId = Number.isSafeInteger(requestId) && requestId! > 0 && requestId! <= 9 ? requestId : null;
    this.elapsedMs = Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 ? Math.min(elapsedMs, 60_000) : 0;
  }
  toJSON() { return { stage:this.stage, code:this.code, method:this.method, requestId:this.requestId, elapsedMs:this.elapsedMs }; }
}
