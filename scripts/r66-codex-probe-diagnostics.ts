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

// Private local recovery journal. Its contents never enter the public DTO.
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

type Phase = 'preflight' | 'app_server';
type GroupState = 'intent' | 'spawned' | 'closed' | 'not_quiescent' | 'unobserved';
interface PrivateGroup {
  phase: Phase;
  state: GroupState;
  pid: number | null;
  pgid: number | null;
  startSha256: string | null;
  executableSha256: string | null;
  canaries: string[];
  exitCode: number | null;
  signal: string | null;
}
export interface ProbeJournal {
  readonly root: string;
  readonly runId: string;
  intent(phase: Phase, canaries?: string[]): number;
  spawned(index: number, pid: number | undefined): void;
  finish(index: number, state: GroupState, exitCode: number | null, signal: string | null): void;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function processIdentity(pid: number, field: 'lstart=' | 'comm='): string | null {
  try {
    // Only the digest is retained. ps is a bounded, read-only local query.
    const value = execFileSync('/bin/ps', ['-p',String(pid),'-o',field], {
      encoding:'utf8', timeout:1000, maxBuffer:4096, stdio:['ignore','pipe','ignore'],
      env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},
    }).trim();
    return value ? digest(value) : null;
  } catch { return null; }
}
export function createProbeJournal(root: string, runId: string): ProbeJournal {
  const safeId = z.string().uuid().parse(runId);
  const initial = lstatSync(root);
  const uid = process.getuid?.();
  if (realpathSync(root) !== root || !initial.isDirectory() || initial.isSymbolicLink() ||
      initial.uid !== uid || (initial.mode & 0o777) !== 0o700 ||
      path.basename(root) !== 'fw-r66-codex-' + safeId) throw new Error('PRIVATE_JOURNAL_UNAVAILABLE');
  const file = path.join(root,'probe-recovery.json');
  const groups: PrivateGroup[] = [];
  function persist(first = false) {
    const current = lstatSync(root);
    if (current.dev !== initial.dev || current.ino !== initial.ino || current.uid !== uid ||
        (current.mode & 0o777) !== 0o700 || !current.isDirectory() || realpathSync(root) !== root) {
      throw new Error('PRIVATE_JOURNAL_UNAVAILABLE');
    }
    const temp = first ? file : path.join(root, '.recovery-' + randomUUID());
    let fd: number | undefined;
    try {
      fd = openSync(temp,'wx',0o600);
      writeFileSync(fd, JSON.stringify({version:1,runId:safeId,root,groups}));
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      if (!first) renameSync(temp,file);
      const dir = openSync(root,'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch {
      if (fd !== undefined) closeSync(fd);
      if (!first) { try { unlinkSync(temp); } catch {} }
      throw new Error('PRIVATE_JOURNAL_UNAVAILABLE');
    }
  }
  persist(true);
  return {root,runId:safeId,
    intent(phase,canaries = []) {
      groups.push({phase,state:'intent',pid:null,pgid:null,startSha256:null,executableSha256:null,
        canaries:[...canaries],exitCode:null,signal:null});
      persist(); return groups.length - 1;
    },
    spawned(index,pid) {
      const g = groups[index];
      if (!g || g.state !== 'intent') throw new Error('PRIVATE_JOURNAL_UNAVAILABLE');
      if (pid && Number.isSafeInteger(pid) && pid > 1) {
        g.pid = pid; g.pgid = pid;
        // Persist numeric ownership before attempting the optional identity queries.
        g.state = 'spawned'; persist();
        g.startSha256 = processIdentity(pid,'lstart=');
        g.executableSha256 = processIdentity(pid,'comm=');
      } else g.state = 'unobserved';
      persist();
    },
    finish(index,state,exitCode,signal) {
      const g = groups[index];
      if (!g) throw new Error('PRIVATE_JOURNAL_UNAVAILABLE');
      Object.assign(g,{state,exitCode,signal});
      persist();
    },
  };
}
