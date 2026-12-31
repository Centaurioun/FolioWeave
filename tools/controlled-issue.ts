import { z } from 'zod';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { setTimeout as delay } from 'node:timers/promises';
import { RunSelection } from '../src/server/production/run.ts';

const stages = z.enum(['create_issue', 'bind_stories', 'plan_images', 'compose_idml']);
const controlled = RunSelection.extend({
  allowedStages: z
    .array(stages)
    .min(1)
    .max(4)
    .default([...stages.options]),
  waitSeconds: z.number().int().min(0).max(900).default(0),
  maxProposals: z.number().int().min(1).max(4).default(4),
});
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const state = RunSelection.extend({
  readyToPropose: z.boolean(),
  publicationApproved: z.literal(false),
  reason: z.string().optional(),
  stage: z.enum(['create_issue', 'bind_stories', 'plan_images', 'compose_idml']).optional(),
  expectedDigest: hash.optional(),
  requestId: hash.optional(),
}).passthrough();

async function invoke(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args });
  const content = reply.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text')
    throw new Error('INVALID_RUN_REPLY');
  const body: unknown = JSON.parse(content[0].text);
  if (reply.isError) throw new Error(typeof body === 'string' ? body : 'RESUME_BEFORE_RETRY');
  return body;
}

// The workspace writer owns execution in both local and manual modes.
export async function controlledIssue(client: Client, input: unknown) {
  const parsed = controlled.safeParse(input);
  if (!parsed.success) throw new Error('EXPECTED_RUN_SELECTION_AND_OPTIONAL_WAIT');
  const { waitSeconds, maxProposals, allowedStages, ...selection } = parsed.data;
  const until = Date.now() + 1000 * waitSeconds;
  const sent = new Set<string>();
  let lastRequest: string | undefined;
  let interval = 1500;
  for (;;) {
    const view = state.parse(await invoke(client, 'resume_issue_run', selection));
    if (view.runRef !== selection.runRef || view.projectId !== selection.projectId)
      throw new Error('RUN_SELECTION_CHANGED');
    const result = {
      view,
      proposed: sent.size,
      publicationApproved: false,
      resume: { ...selection },
      remainingProposals: maxProposals - sent.size,
      allowedStages,
    };
    if (!view.readyToPropose) {
      if (view.reason !== 'await-editor' || !view.stage || !view.requestId || Date.now() >= until)
        return result;
      if (lastRequest !== view.requestId) {
        lastRequest = view.requestId;
        process.stderr.write(
          JSON.stringify({ stage: view.stage, requestId: view.requestId, waitingForEditor: true }) + '\n',
        );
      }
      await delay(Math.min(interval, Math.max(0, until - Date.now())));
      interval = Math.min(10000, interval + 1500);
      continue;
    }
    if (!view.stage || !view.expectedDigest || (view.requiresPairedEditor !== true && view.automaticLocal !== true))
      throw new Error('REVIEW_STEP_REQUIRED');
    if (!allowedStages.includes(view.stage)) return { ...result, stop: 'stage-not-permitted' };
    if (sent.has(view.stage) || sent.size >= maxProposals || (waitSeconds && Date.now() >= until))
      return result;
    sent.add(view.stage);
    interval = 1500;
    const reply = z
      .object({
        projectId: z.literal(selection.projectId),
        runRef: z.literal(selection.runRef),
        publicationApproved: z.literal(false),
        view: z
          .object({
            stage: stages.optional(),
            receipt: z
              .object({
                requestId: hash,
                state: z.string(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      })
      .parse(
        await invoke(client, 'run_controlled_issue', {
          ...selection,
          expectedFirstDigest: view.expectedDigest,
          allowedStages: [view.stage],
          waitSeconds: 0,
          maxProposals: 1,
        }),
      );
    if (!reply.view.receipt) return { ...result, view: reply.view, next: 'resume_issue_run' };
    if (reply.view.stage !== view.stage) throw new Error('RUN_STAGE_CHANGED');
    const receipt = reply.view.receipt;
    if (receipt.state === 'applied' && view.automaticLocal === true) continue;
    if (receipt.state !== 'pending' || !waitSeconds)
      return {
        ...selection,
        stage: view.stage,
        receipt,
        proposed: sent.size,
        publicationApproved: false,
        next: 'resume_issue_run',
        resume: selection,
        allowedStages,
        remainingProposals: maxProposals - sent.size,
      };
  }
}

export async function produceIssue(client: Client, name: string, input: unknown) {
  const { recipe, waitSeconds, maxProposals, allowedStages } = controlled
    .pick({ waitSeconds: true, maxProposals: true, allowedStages: true })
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
  return controlledIssue(client, { ...selection, waitSeconds, maxProposals, allowedStages });
}
