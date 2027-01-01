import { discoverStyleHistory, StyleHistory, styleConsensus } from '../production/style-consensus.ts';
import { AutomaticStyles } from '../production/drafts.ts';
import { IssueError, Window, windowOf } from '../production/issue.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { NativeRunControls } from './neon106/native-stage-input.ts';
import { RUN_STEPS } from '../production/neon106/run-storage.ts';
import {
  listRuns,
  nextRunStep,
  previewAdjustment,
  Recipe,
  RunAdjustment,
  runHistory,
  RunSelection,
  savedRecipe,
  saveRecipe,
} from '../production/run.ts';
import type { ProjectRepository } from '../repository.ts';
import { bounded, failure, readHints, sessionRunView } from './production-responses.ts';
import { proposalHints, proposalReply, type registerAgentProposals } from './agent-proposals.ts';
import { verifyProposalSessionLease, type ProposalLeaseVerifier } from './proposal-lease.ts';
import {
  buildImportedIssueSummary,
  buildInspectCategoryItems,
  ImportedIssueSchema,
  runControlledIssueLoop,
  validateImportedImageDispositions,
} from './neon106/production-runs-helpers.ts';

// Derive the persisted options from the same schema exposed to import callers.
// Intake and source identity always come from the verified receipts below.
const importedRecipeOptions = Recipe.omit({ source: true, intake: true, parentRunRef: true }).strip();

interface RunTools {
  server: McpServer;
  read: () => Promise<ProjectRepository>;
  root: string;
  verifyLease: ProposalLeaseVerifier;
}

interface ExecutionTools extends RunTools {
  submit: ReturnType<typeof registerAgentProposals>;
  env: NodeJS.ProcessEnv;
}

async function readProject(read: RunTools['read'], projectId: string) {
  const repo = await read();
  if (repo.getProject(projectId)?.isSampleData !== false) throw new IssueError('REAL_PROJECT_REQUIRED');
  return repo;
}

function registerStyleHistory({ server, read, root }: RunTools): void {
  server.registerTool(
    'preview_issue_style_history',
    {
      description:
        'Omit styleHistory to discover up to recentIssues applied plans for this exact template. Pass returned styleHistory to a new recipe or adjustment. Compare one to six applied composition request IDs across independent plans in the same project. Match the current issue by source key and unique style metadata. Review conflicts and visual equivalence. No authority or blank paragraph policy transfers.',
      annotations: readHints,
      inputSchema: AutomaticStyles.extend({
        ...Window,
        styleHistory: StyleHistory.optional(),
        recentIssues: z.number().int().min(1).max(6).default(3),
        conflictsOnly: z.boolean().default(false),
      }),
    },
    async ({ styleHistory, recentIssues, overrides, offset, expectedSnapshot, conflictsOnly, ...selection }) => {
      try {
        const repo = await readProject(read, selection.projectId);
        if (offset && !styleHistory) throw new IssueError('PIN_STYLE_HISTORY_FOR_PAGINATION');
        const history=styleHistory ?? await discoverStyleHistory(root,selection,recentIssues);
        const result = await styleConsensus(root, repo, selection, history, overrides);
        return bounded({
          ...windowOf(conflictsOnly ? result.unresolved : result.items, { offset, expectedSnapshot }, [
            result.snapshot,
            conflictsOnly,
          ]),
          styleHistory: history,
          templateSha256: selection.layoutSha256,
          styleProfile:result.profile,
          conflicts: result.unresolved.length,
          reviewRequired: true,
          visualEquivalenceVerified: false,
          next: result.unresolved.length ? 'inspect_manuscript_styles' : 'preview_issue_adjustment',
        });
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerImportedIssuePreview({ server, read, root }: RunTools): void {
  server.registerTool(
    'preview_imported_issue',
    {
      description:
        'Turn applied inbox receipts into an ordered issue. Every imported Word file must be included once. Initial preview uses receipt order only for discovery. Preview again with explicit order for multiple articles. Use section labels keyed by manuscript hash.',
      annotations: readHints,
      inputSchema: ImportedIssueSchema.extend({
        offset: z.number().int().min(0).max(500).default(0),
      }),
    },
    async ({ offset, ...input }) => {
      try {
        const { draft, layouts, images, referenceOnly, ...summary } =
          await buildImportedIssueSummary(await read(), root, input);
        const rows = [
          ...draft.manuscripts.map((r, i) => ({ kind: 'docx', position: i + 1, ...r })),
          ...layouts.map((r) => ({ kind: 'idml', ...r })),
          ...images.map((r) => ({ kind: 'image', ...r })),
          ...referenceOnly.map((r) => ({ ...r, role: 'reference-only' })),
        ];
        return bounded({
          ...summary,
          imagesRequiringDisposition: images.length,
          referenceOnlyCount: referenceOnly.length,
          total: rows.length,
          items: rows.slice(offset, offset + 12),
          nextOffset: offset + 12 < rows.length ? offset + 12 : null,
          requiresExplicitOrder: !input.order && draft.manuscripts.length > 1,
          order: input.order ? 'explicit' : 'import-order',
          estimatedOnly: true,
          manuscripts: draft.manuscripts.length,
        });
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerImportedIssueStart({ server, read, root, verifyLease }: RunTools): void {
  server.registerTool(
    'start_imported_issue',
    {
      description:
        'Save a resumable recipe from the complete reviewed inbox selection. Creates no document. Use resume_issue_run before advancing.',
      annotations: proposalHints,
      inputSchema: ImportedIssueSchema.extend({
        ...importedRecipeOptions.shape,
        expectedDigest: ProposalHash,
        deferredImages: z
          .array(
            z
              .object({
                sourceSha256: ProposalHash,
                reason: z.enum(['reference-only', 'alternate', 'not-for-this-issue']),
              })
              .strict()
          )
          .max(400)
          .default([]),
      }),
    },
    async (input) => {
      try {
        const lease = await verifyLease();
        if (!lease.ok) return proposalReply(lease.code, true);
        const repo = await read();
        const { draft, expectedDigest, images: assets } = await buildImportedIssueSummary(
          repo,
          root,
          input
        );
        if (!input.order && draft.manuscripts.length > 1) {
          throw new IssueError('PREVIEW_EXPLICIT_ARTICLE_ORDER_FIRST');
        }
        if (expectedDigest !== input.expectedDigest) {
          throw new IssueError('RESTART_IMPORT_PREVIEW');
        }
        validateImportedImageDispositions({
          assignedSources: input.images?.sources ?? [],
          deferredImages: input.deferredImages,
          importedImages: assets,
          manuscriptCount: draft.manuscripts.length,
        });
        const parsed = Recipe.parse({
          ...importedRecipeOptions.parse(input),
          intake: {
            receipts: input.importRequests,
            digest: expectedDigest,
            deferredImages: input.deferredImages,
          },
          source: { ...draft, kind: 'new' },
        });
        return bounded(await saveRecipe(root, repo, parsed));
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerRunHistoryAndStart({ server, read, root, submit, verifyLease }: ExecutionTools): void {
  server.registerTool(
    'start_issue_run',
    {
      description:
        'Save immutable production choices for a new or existing issue. Supply an explicit layout or two to six pinned references. Does not authorize execution. Reuse the exact input after a lost response.',
      annotations: proposalHints,
      inputSchema: Recipe.omit({ intake: true, parentRunRef: true }),
    },
    async (input) => {
      try {
        const lease = await verifyLease();
        if (!lease.ok) return proposalReply(lease.code, true);
        return bounded(await saveRecipe(root, await read(), input));
      } catch (e) {
        return failure(e);
      }
    }
  );

  server.registerTool(
    'list_issue_runs',
    {
      description:
        'Find saved production recipes from another agent session. Continue with nextCursor even after an empty page. Labels are untrusted.',
      annotations: readHints,
      inputSchema: z.object({ projectId: ProposalId, cursor: ProposalHash.optional() }).strict(),
    },
    async (input) => {
      try {
        await readProject(read, input.projectId);
        return bounded(await listRuns(root, input.projectId, input.cursor));
      } catch (e) {
        return failure(e);
      }
    }
  );

  server.registerTool(
    'get_issue_run_history',
    {
      description:
        'Inspect proposal states and decision deadlines after interruption or a changed plan. Does not recompose, retry, or infer present artifact validity from old receipts.',
      annotations: readHints,
      inputSchema: RunSelection,
    },
    async (selection) => {
      try {
        await readProject(read, selection.projectId);
        const history = await runHistory(root, selection);
        if (history.blocked && !(await submit.requiresEditorApproval())) {
          for (const row of history.items) {
            if (row.resolution === 'await-editor') row.resolution = 'reconcile-do-not-retry';
          }
        }
        return bounded(history);
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerRecipeInspection({ server, read, root }: RunTools): void {
  server.registerTool(
    'inspect_issue_run',
    {
      description:
        'Inspect immutable recipe choices by category. No source prose, filenames, approval secrets or arbitrary filesystem paths.',
      annotations: readHints,
      inputSchema: RunSelection.extend({
        category: z.enum(['sources', 'images', 'references', 'policy', 'styles']).default('sources'),
        offset: z.number().int().nonnegative().max(5000).default(0),
      }),
    },
    async ({ category, offset, ...selection }) => {
      try {
        await readProject(read, selection.projectId);
        const r = await savedRecipe(root, selection);
        const items = buildInspectCategoryItems(r, category);
        return bounded({
          ...selection,
          category,
          styleHistory: r.styleHistory,
          parentRunRef: r.parentRunRef,
          source: r.source.kind,
          nativeWordStructures: r.nativeWordStructures === true,
          allowDraftFontWarnings: r.allowDraftFontWarnings === true,
          importDigest: r.intake?.digest,
          budget: r.source.kind === 'new' ? r.source.targetPageBudget : undefined,
          scenario: r.policy?.scenario ?? 'conservative',
          minimumPpi: r.images?.minimumPpi,
          maximumEmptyPercent: r.images?.maximumEmptyPercent,
          styleProfile:r.styleProfile,
          emphasis: r.overrides?.emphasis,
          typography: r.overrides?.templateTypography,
          items: items.slice(offset, offset + 12),
          total: items.length,
          nextOffset: offset + 12 < items.length ? offset + 12 : null,
        });
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerRunAdjustments({ server, read, root, verifyLease }: RunTools): void {
  server.registerTool(
    'preview_issue_adjustment',
    {
      description:
        'Review a replacement recipe for the same approved plan version. Supply a fresh requestKey. Submitted and uncertain work must be resolved first. No content or previous recipe is changed.',
      annotations: readHints,
      inputSchema: RunAdjustment,
    },
    async (input) => {
      try {
        return bounded((await previewAdjustment(root, await read(), input)).view);
      } catch (e) {
        return failure(e);
      }
    }
  );

  server.registerTool(
    'adjust_issue_run',
    {
      description:
        'Save a reviewed alternative as a separate run. No prior approval applies to a new proposal. Continue using the new runRef.',
      annotations: proposalHints,
      inputSchema: RunAdjustment.extend({ expectedDigest: ProposalHash }),
    },
    async ({ expectedDigest, ...input }) => {
      try {
        const lease = await verifyLease();
        if (!lease.ok) return proposalReply(lease.code, true);
        const repo = await read();
        const { recipe, view } = await previewAdjustment(root, repo, input);
        if (expectedDigest !== view.expectedDigest) {
          throw new IssueError('RESTART_ADJUSTMENT_PREVIEW');
        }
        return bounded({
          ...(await saveRecipe(root, repo, recipe)),
          parentRunRef: input.runRef,
          next: 'resume_issue_run',
        });
      } catch (e) {
        return failure(e);
      }
    }
  );
}

function registerControlledRun({ server, read, root, submit, env, verifyLease }: ExecutionTools): void {
  const activeRuns = new Set<string>();
  server.registerTool(
    'run_controlled_issue',
    {
      description:
        'Advance only allowed stages of a saved issue. Automatic local mode may execute native stages under the writer lease. allowLaunch defaults to false. Manual proposals require paired editor approval. Stop on uncertainty or changed scope. Never approves publication.',
      annotations: proposalHints,
      inputSchema: RunSelection.extend({
        ...NativeRunControls.shape,
        expectedFirstDigest: ProposalHash.optional(),
        allowedStages: z
          .array(z.enum(RUN_STEPS))
          .min(1)
          .max(RUN_STEPS.length),
        waitSeconds: z.number().int().min(0).max(40).default(0),
        maxProposals: z.number().int().positive().max(RUN_STEPS.length).default(1),
      }),
    },
    async (input, extra) => {
      const lease = await verifyLease();
      if (!lease.ok) return proposalReply(lease.code, true);
      const { projectId, runRef, allowedStages, waitSeconds, maxProposals, expectedFirstDigest } = input;
      const selection = { projectId, runRef };
      if (activeRuns.has(selection.projectId)) {
        return proposalReply('PROJECT_ALREADY_ADVANCING', true);
      }
      activeRuns.add(selection.projectId);
      try {
        return await runControlledIssueLoop({
          root,
          read,
          submit,
          selection,
          env,
          nativeControls: NativeRunControls.parse(input),
          allowedStages,
          expectedFirstDigest,
          waitSeconds,
          maxProposals,
          signal: extra.signal,
        });
      } catch (e) {
        return failure(e);
      } finally {
        activeRuns.delete(selection.projectId);
      }
    }
  );
}

function registerSingleStepTools({ server, read, root, submit, env, verifyLease }: ExecutionTools): void {
  server.registerTool(
    'resume_issue_run',
    {
      description:
        'Read the next action from saved versions, proposal receipts and source hashes. Pin expectedDigest to advance_issue_run for proposals, advance_native_stage for native work or expectedFirstDigest in run_controlled_issue.',
      annotations: readHints,
      inputSchema: RunSelection,
    },
    async (input) => {
      try {
        return bounded(sessionRunView((await nextRunStep(root, await read(), input, env)).view));
      } catch (e) {
        return failure(e);
      }
    }
  );

  server.registerTool(
    'advance_issue_run',
    {
      description:
        'Recompute and submit one reviewed proposal. Auto mode applies drafts. Manual mode requires paired editor approval. Use resume_issue_run after submission, interruption or lost response. No retry of uncertain work.',
      annotations: proposalHints,
      inputSchema: RunSelection.extend({ expectedDigest: ProposalHash }),
    },
    async ({ expectedDigest, ...input }) => {
      try {
        const lease = await verifyLease();
        if (!lease.ok) return proposalReply(lease.code, true);
        const { view, proposal } = await nextRunStep(root, await read(), input, env);
        if (!proposal) return bounded(sessionRunView(view));
        if (proposal.expectedDigest !== expectedDigest) {
          return proposalReply('STEP_CHANGED_RESUME_FIRST', true);
        }
        return await submit(proposal.key, proposal.action);
      } catch (e) {
        return failure(e);
      }
    }
  );
}

export function registerProductionRuns(
  server: McpServer,
  read: () => Promise<ProjectRepository>,
  root: string,
  submit: ReturnType<typeof registerAgentProposals>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const verifyLease: ProposalLeaseVerifier = submit.verifyLease ?? (() => verifyProposalSessionLease(root));
  const tools = { server, read, root, submit, env, verifyLease };
  registerStyleHistory(tools);
  registerImportedIssuePreview(tools);
  registerImportedIssueStart(tools);
  registerRunHistoryAndStart(tools);
  registerRecipeInspection(tools);
  registerRunAdjustments(tools);
  registerControlledRun(tools);
  registerSingleStepTools(tools);
}
