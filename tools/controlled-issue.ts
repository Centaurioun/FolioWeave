import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { NativeRunControls, nativeRecoveryTool } from '../src/server/mcp/neon106/native-stage-input.ts';
import { isNativeRunStep, NATIVE_RUN_STEPS, RUN_STEPS, type RunStep } from '../src/server/production/neon106/run-storage.ts';
import { RunSelection } from '../src/server/production/run.ts';

const stages = z.enum(RUN_STEPS);
const nativeStages = z.enum(NATIVE_RUN_STEPS);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const controlled = RunSelection.extend({
  allowedStages: z
    .array(stages)
    .min(1)
    .max(RUN_STEPS.length)
    .default([...stages.options]),
  waitSeconds: z.number().int().min(0).max(900).default(0),
  maxProposals: z.number().int().min(1).max(RUN_STEPS.length).default(RUN_STEPS.length),
  expectedFirstDigest: hash.optional(),
  ...NativeRunControls.shape,
});
const state = RunSelection.extend({
  readyToPropose: z.boolean(),
  publicationApproved: z.literal(false),
  reason: z.string().optional(),
  stage: stages.optional(),
  expectedDigest: hash.optional(),
  requestId: hash.optional(),
  readyForNativeStage: z.boolean().optional(),
  automaticLocal: z.boolean().optional(),
  requiresPairedEditor: z.boolean().optional(),
}).passthrough();

type ControlledConfig = z.infer<typeof controlled>;
type RunViewState = z.infer<typeof state>;

const ProposalReplySchema = z.object({
  projectId: z.string(),
  runRef: z.string(),
  publicationApproved: z.literal(false),
  view: z
    .object({
      stage: stages.optional(),
      receipt: z.object({ requestId: hash, state: z.string() }).passthrough().optional(),
    })
    .passthrough(),
});

const NativeProposalReplySchema = z.object({
  projectId: z.string(),
  runRef: z.string(),
  stage: nativeStages,
  requestId: hash,
  state: z.string(),
  requiresOperatorApproval: z.literal(true).optional(),
  publicationApproved: z.literal(false),
});

const NativeRecordReplySchema = z.object({
  projectId: z.string(),
  runRef: z.string(),
  stage: nativeStages,
  record: z.object({ stage: nativeStages, status: z.string() }).passthrough(),
  nextStage: nativeStages.nullable(),
  publicationApproved: z.literal(false),
});

const NativeReplySchema = z.union([NativeProposalReplySchema, NativeRecordReplySchema]);

// Save, reopen, export and verification together can exceed the SDK's minute.
const NATIVE_STAGE_TIMEOUT_MS = 300_000;

function nativeTimeout(name: string, args: Record<string, unknown>) {
  if (name === 'advance_native_stage') return NATIVE_STAGE_TIMEOUT_MS;
  if (name !== 'run_controlled_issue' || !Array.isArray(args.allowedStages)) return;
  const allowed = new Set(args.allowedStages);
  const count = NATIVE_RUN_STEPS.filter(stage => allowed.has(stage)).length;
  if (!count) return;
  // The MCP loop defaults to one submission and can also wait up to 40s for
  // the editor. Only distinct allowed native steps can consume a stage budget.
  const limit = typeof args.maxProposals === 'number' && Number.isSafeInteger(args.maxProposals)
    && args.maxProposals > 0 ? args.maxProposals : 1;
  return 60_000 + NATIVE_STAGE_TIMEOUT_MS * Math.min(count, limit);
}

export class NativeOutcomeUnknown extends Error {
  constructor(readonly resume: z.infer<typeof RunSelection> | undefined) {
    super('NATIVE_STAGE_OUTCOME_UNKNOWN');
  }
}

export async function callCliTool(client: Pick<Client, 'callTool'>, name: string, args: Record<string, unknown>) {
  const timeout = nativeTimeout(name, args);
  try {
    return await client.callTool({ name, arguments: args }, undefined, timeout ? { timeout } : undefined);
  } catch (error) {
    if (!timeout) throw error;
    // A transport failure does not establish whether the host completed a write.
    throw new NativeOutcomeUnknown(RunSelection.strip().safeParse(args).data);
  }
}

async function invoke(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await callCliTool(client, name, args);
  const content = reply.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text') {
    throw new Error('INVALID_RUN_REPLY');
  }
  const body: unknown = JSON.parse(content[0].text);
  if (reply.isError) throw new Error(typeof body === 'string' ? body : 'RESUME_BEFORE_RETRY');
  return body;
}

type StepSnapshot = {
  view: RunViewState;
  proposed: number;
  publicationApproved: false;
  resume: { projectId: string; runRef: string };
  remainingProposals: number;
  allowedStages: RunStep[];
};

export type ControlledIssueResult =
  | StepSnapshot
  | (StepSnapshot & { stop: 'stage-not-permitted' | 'step-changed'; next: 'resume_issue_run' })
  | (StepSnapshot & { stage: RunStep | undefined; error: string; next: ReturnType<typeof nativeRecoveryTool> })
  | (Omit<StepSnapshot, 'view'> & { view: Record<string, unknown>; next: 'resume_issue_run' })
  | {
      projectId: string;
      runRef: string;
      stage: RunStep;
      nativeRecord: Record<string, unknown>;
      nextStage: RunStep | null;
      proposed: number;
      publicationApproved: false;
      next: 'resume_issue_run' | 'inspect_native_stages';
      resume: { projectId: string; runRef: string };
      allowedStages: RunStep[];
      remainingProposals: number;
    }
  | {
      projectId: string;
      runRef: string;
      stage: RunStep | undefined;
      receipt: { requestId: string; state: string; [key: string]: unknown };
      proposed: number;
      publicationApproved: false;
      next: 'resume_issue_run';
      resume: { projectId: string; runRef: string };
      allowedStages: RunStep[];
      remainingProposals: number;
    };

function buildStepSnapshot(
  config: Pick<ControlledConfig, 'projectId' | 'runRef' | 'allowedStages' | 'maxProposals'>,
  view: RunViewState,
  proposedCount: number,
): StepSnapshot {
  return {
    view,
    proposed: proposedCount,
    publicationApproved: false,
    resume: { projectId: config.projectId, runRef: config.runRef },
    remainingProposals: config.maxProposals - proposedCount,
    allowedStages: config.allowedStages,
  };
}

function canAutoWaitForEditor(view: RunViewState, until: number): boolean {
  return view.automaticLocal !== true && view.reason === 'await-editor' && Boolean(view.stage) &&
    Boolean(view.requestId) && Date.now() < until;
}

function logWaitingRequest(view: RunViewState, lastRequest: string | undefined): string | undefined {
  if (!view.requestId || lastRequest === view.requestId) return lastRequest;
  process.stderr.write(
    JSON.stringify({ stage: view.stage, requestId: view.requestId, waitingForEditor: true }) + '\n',
  );
  return view.requestId;
}

function isStageSubmissionBlocked(
  stage: RunStep,
  sent: ReadonlySet<string>,
  config: Pick<ControlledConfig, 'maxProposals' | 'waitSeconds'>,
  until: number,
): boolean {
  if (sent.has(stage) || sent.size >= config.maxProposals) return true;
  return Boolean(config.waitSeconds && Date.now() >= until);
}

type StepExecutionOutcome =
  | { continueLoop: true }
  | { continueLoop: false; output: ControlledIssueResult };

async function executeNativeStageStep(
  client: Client,
  config: ControlledConfig,
  view: RunViewState,
  sent: Set<string>,
): Promise<StepExecutionOutcome> {
  const selection = { projectId: config.projectId, runRef: config.runRef };
  const snapshot = buildStepSnapshot(config, view, sent.size);
  try {
    const raw = await invoke(client, 'advance_native_stage', {
      ...selection,
      expectedDigest: view.expectedDigest,
      stage: view.stage,
      ...NativeRunControls.parse(config),
    });
    const reply = NativeReplySchema.parse(raw);
    if (reply.projectId !== selection.projectId || reply.runRef !== selection.runRef) {
      throw new Error('RUN_SELECTION_CHANGED');
    }
    if (reply.stage !== view.stage) throw new Error('RUN_STAGE_CHANGED');
    if ('record' in reply) {
      if (reply.record.stage !== view.stage) throw new Error('RUN_STAGE_CHANGED');
      sent.add(reply.stage);
      const failed = reply.record.status !== 'completed' && reply.record.status !== 'skipped';
      if (!failed && sent.size < config.maxProposals && reply.nextStage) {
        return { continueLoop: true };
      }
      return {
        continueLoop: false,
        output: {
          ...selection,
          stage: reply.stage,
          nativeRecord: reply.record,
          nextStage: reply.nextStage,
          proposed: sent.size,
          publicationApproved: false,
          next: failed ? 'inspect_native_stages' : 'resume_issue_run',
          resume: selection,
          allowedStages: config.allowedStages,
          remainingProposals: config.maxProposals - sent.size,
        },
      };
    }
    sent.add(reply.stage);
    return {
      continueLoop: false,
      output: {
        ...selection,
        stage: reply.stage,
        receipt: {
          requestId: reply.requestId,
          state: reply.state,
          requiresOperatorApproval: true,
        },
        proposed: sent.size,
        publicationApproved: false,
        next: 'resume_issue_run',
        resume: selection,
        allowedStages: config.allowedStages,
        remainingProposals: config.maxProposals - sent.size,
      },
    };
  } catch (error) {
    const code = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
      ? error.message : 'NATIVE_STAGE_OUTCOME_UNKNOWN';
    return {
      continueLoop: false,
      output: {
        ...snapshot,
        view: { ...view, readyToPropose: false, readyForNativeStage: false },
        stage: view.stage,
        error: code,
        next: nativeRecoveryTool(code),
      },
    };
  }
}

async function executeProposalStep(
  client: Client,
  config: ControlledConfig,
  view: RunViewState,
  sent: Set<string>,
): Promise<StepExecutionOutcome> {
  const selection = { projectId: config.projectId, runRef: config.runRef };
  const snapshot = buildStepSnapshot(config, view, sent.size);
  const raw = await invoke(client, 'run_controlled_issue', {
    ...selection,
    expectedFirstDigest: view.expectedDigest,
    allowedStages: [view.stage],
    waitSeconds: 0,
    maxProposals: 1,
  });
  const reply = ProposalReplySchema.parse(raw);
  if (reply.projectId !== selection.projectId || reply.runRef !== selection.runRef) {
    throw new Error('RUN_SELECTION_CHANGED');
  }
  if (!reply.view.receipt) {
    return { continueLoop: false, output: { ...snapshot, view: reply.view, next: 'resume_issue_run' } };
  }
  if (reply.view.stage !== view.stage) throw new Error('RUN_STAGE_CHANGED');
  sent.add(view.stage!);
  const receipt = reply.view.receipt;
  if (receipt.state === 'applied' && view.automaticLocal === true) {
    return { continueLoop: true };
  }
  if (receipt.state === 'pending' && view.automaticLocal !== true && config.waitSeconds) {
    return { continueLoop: true };
  }
  return {
    continueLoop: false,
    output: {
      ...selection,
      stage: view.stage,
      receipt,
      proposed: sent.size,
      publicationApproved: false,
      next: 'resume_issue_run',
      resume: selection,
      allowedStages: config.allowedStages,
      remainingProposals: config.maxProposals - sent.size,
    },
  };
}

function isValidProposableStep(view: RunViewState): boolean {
  return Boolean(view.stage && view.expectedDigest && (view.requiresPairedEditor || view.automaticLocal));
}

async function processSingleControlledIteration(params: {
  client: Client;
  config: ControlledConfig;
  sent: Set<string>;
  until: number;
  stateRef: { lastRequest: string | undefined; interval: number };
}): Promise<StepExecutionOutcome> {
  const { client, config, sent, until, stateRef } = params;
  const selection = { projectId: config.projectId, runRef: config.runRef };
  const view = state.parse(await invoke(client, 'resume_issue_run', selection));
  if (view.runRef !== config.runRef || view.projectId !== config.projectId) {
    throw new Error('RUN_SELECTION_CHANGED');
  }
  const snapshot = buildStepSnapshot(config, view, sent.size);
  // Native readiness is independent of proposal readiness. Manual views may
  // offer native review, but only the automatic writer may dispatch here.
  const native = view.stage && isNativeRunStep(view.stage);
  const ready = native
    ? view.readyForNativeStage && view.automaticLocal === true && view.requiresPairedEditor !== true
    : view.readyToPropose;
  if (!ready) {
    if (!canAutoWaitForEditor(view, until)) return { continueLoop: false, output: snapshot };
    stateRef.lastRequest = logWaitingRequest(view, stateRef.lastRequest);
    await delay(Math.min(stateRef.interval, Math.max(0, until - Date.now())));
    stateRef.interval = Math.min(10000, stateRef.interval + 1500);
    return { continueLoop: true };
  }
  if (!isValidProposableStep(view)) throw new Error('REVIEW_STEP_REQUIRED');
  if (!sent.size && config.expectedFirstDigest && config.expectedFirstDigest !== view.expectedDigest) {
    return { continueLoop: false, output: { ...snapshot, stop: 'step-changed', next: 'resume_issue_run' } };
  }
  if (!config.allowedStages.includes(view.stage!)) {
    return { continueLoop: false, output: { ...snapshot, stop: 'stage-not-permitted', next: 'resume_issue_run' } };
  }
  if (isStageSubmissionBlocked(view.stage!, sent, config, until)) {
    return { continueLoop: false, output: snapshot };
  }
  stateRef.interval = 1500;
  return native
    ? executeNativeStageStep(client, config, view, sent)
    : executeProposalStep(client, config, view, sent);
}

// The workspace writer owns execution in both local and manual modes.
export async function controlledIssue(client: Client, input: unknown): Promise<ControlledIssueResult> {
  const parsed = controlled.safeParse(input);
  if (!parsed.success) throw new Error('EXPECTED_RUN_SELECTION_AND_OPTIONAL_WAIT');
  const config = parsed.data;
  const until = Date.now() + 1000 * config.waitSeconds;
  const sent = new Set<string>();
  const stateRef = { lastRequest: undefined as string | undefined, interval: 1500 };

  for (;;) {
    const outcome = await processSingleControlledIteration({ client, config, sent, until, stateRef });
    if (!outcome.continueLoop) return outcome.output;
  }
}

export async function produceIssue(client: Client, name: string, input: unknown) {
  const { recipe, ...controls } = controlled
    .omit({ projectId: true, runRef: true })
    .extend({ recipe: z.record(z.string(), z.unknown()) })
    .strict()
    .parse(input);
  if (name !== 'start_issue_run' && name !== 'start_imported_issue') throw new Error('INVALID_START_TOOL');
  const selection = RunSelection.strip().parse(await invoke(client, name, recipe));
  const expected =
    name === 'start_imported_issue'
      ? recipe.projectId
      : z.object({ projectId: z.string() }).parse(recipe.source).projectId;
  if (selection.projectId !== expected) throw new Error('RUN_SELECTION_CHANGED');
  process.stderr.write(JSON.stringify({ ...selection, resume: 'issue auto' }) + '\n');
  return controlledIssue(client, { ...selection, ...controls });
}
