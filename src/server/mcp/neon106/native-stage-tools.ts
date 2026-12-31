import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../../packages/contracts/src/agent-proposals.ts';
import { evaluateLiveNativeBridgeStatus } from '../../../../packages/native-bridge/src/live-bridge-status.ts';
import { localDraftWriterRunning } from '../../agent-proposal-store.ts';
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import {
  advanceNativeStage,
  inspectNativeImageQc,
  inspectNativeStages,
  inspectNativeTocAndFolios,
  inspectThreeWayRevision,
  RunSelection,
} from '../../production/run.ts';
import { NATIVE_RUN_STEPS } from '../../production/neon106/run-storage.ts';
import type { Settings } from '../../production/issue.ts';
import type { ProjectRepository } from '../../repository.ts';
import { proposalHints } from '../agent-proposals.ts';
import type { LoopbackWriteClient } from '../loopback-write-client.ts';
import { bounded, failure, readHints } from '../production-responses.ts';
import { isExplicitAutoLocalMode } from '../standalone-auto-writer.ts';

type RepoReader = () => Promise<ProjectRepository>;

export const ADVANCE_NATIVE_STAGE_SCHEMA = RunSelection.extend({
  expectedDigest: ProposalHash.optional(),
  stage: z.enum(NATIVE_RUN_STEPS).optional(),
  allowLaunch: z.boolean().default(false),
  nativeDocumentId: z.union([z.number().int().positive(), z.string().trim().min(1).max(160)]).optional(),
  nativeDocumentPath: z.string().trim().min(1).max(1024).nullable().optional(),
  minimumPpi: z.number().int().min(1).max(2400).optional(),
  retouchedLayoutFileId: ProposalId.optional(),
  retouchedLayoutSha256: ProposalHash.optional(),
});

const THREE_WAY_INSPECT_SCHEMA = RunSelection.extend({
  layoutFileId: ProposalId.optional(),
  layoutSha256: ProposalHash.optional(),
});

export function registerNativeStageInspectionTools(
  server: McpServer,
  read: RepoReader,
  settings: Settings,
): void {
  server.registerTool(
    'get_native_bridge_status',
    {
      title: 'Inspect local Adobe InDesign bridge status',
      description:
        'Report live Adobe InDesign bridge availability, installed versions, authority provisioning, and supported native capabilities without modifying documents.',
      annotations: readHints,
      inputSchema: z.object({ probe: z.boolean().default(false) }).strict(),
    },
    async (input) => {
      try {
        const automaticLocal =
          (await localDraftWriterRunning(settings.root)) || isExplicitAutoLocalMode(process.env);
        const authorityPresent =
          inspectAuthorityStorage(path.join(settings.root, 'execution-authority-v1')) === 'present';
        const approvalKey = await loadNativeApprovalKey({ dataRoot: settings.root });
        const status = await evaluateLiveNativeBridgeStatus(
          settings,
          {
            automaticLocal,
            localPairingEnabled: true,
            sessionAuthenticated: automaticLocal,
            executionAuthorityProvisioned: authorityPresent,
            approvalKeyConfigured: Boolean(approvalKey),
          },
          { probe: input.probe, allowLaunch: false },
        );
        return bounded({
          localMode: automaticLocal ? 'auto' : 'manual',
          automaticLocal,
          executionAuthorityProvisioned: authorityPresent,
          approvalKeyConfigured: Boolean(approvalKey),
          ...status,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'inspect_native_stages',
    {
      title: 'Inspect all 10 production and native workflow stages',
      description:
        'Return the full RUN_STEPS state across proposal and native InDesign stages (compose, reflow, image QC, TOC convergence, proof rendering, 3-way revision) for cross-client MCP/CLI resumability.',
      annotations: readHints,
      inputSchema: RunSelection,
    },
    async (selection) => {
      try {
        return bounded(await inspectNativeStages(settings.root, await read(), selection));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'inspect_native_image_qc',
    {
      title: 'Inspect native image link extensions, bytes, and PPI QC',
      description:
        'Inspect planned non-font image assets (JPG/PNG/PDF/AI/PSD/TIFF/EPS), byte presence, minimum PPI target, and native image QC checkpoint state.',
      annotations: readHints,
      inputSchema: RunSelection.extend({ minimumPpi: z.number().int().min(1).max(2400).optional() }),
    },
    async ({ minimumPpi, ...selection }) => {
      try {
        return bounded(await inspectNativeImageQc(settings.root, await read(), selection, minimumPpi));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'inspect_native_toc_and_folios',
    {
      title: 'Inspect TOC convergence and folio alignment',
      description:
        'Inspect native TOC update convergence, mismatched folios, unexpected blank pages, and article start order without claiming publication approval.',
      annotations: readHints,
      inputSchema: RunSelection,
    },
    async (selection) => {
      try {
        return bounded(await inspectNativeTocAndFolios(settings.root, await read(), selection));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'inspect_three_way_revision',
    {
      title: 'Inspect 3-way editorial revision state',
      description:
        'Compare original DOCX vs revised DOCX vs retouched INDD/IDML and report selective story revision readiness, preserved retouches, and conflicts without exposing prose.',
      annotations: readHints,
      inputSchema: THREE_WAY_INSPECT_SCHEMA,
    },
    async ({ layoutFileId, layoutSha256, ...selection }) => {
      try {
        const retouched = layoutFileId && layoutSha256 ? { layoutFileId, layoutSha256 } : undefined;
        return bounded(await inspectThreeWayRevision(settings.root, await read(), selection, retouched));
      } catch (error) {
        return failure(error);
      }
    },
  );
}

export function registerNativeStageExecutionWriteTools(
  server: McpServer,
  writeClient: LoopbackWriteClient,
): void {
  server.registerTool(
    'advance_native_stage',
    {
      title: 'Execute or advance the next native InDesign workflow stage',
      description:
        'Advance one native stage (native_compose, native_reflow, native_image_qc, native_toc_convergence, native_proof_render, three_way_revision) using the shared core and single-writer lease. Fails closed if the native InDesign host is unavailable. Never approves publication.',
      annotations: proposalHints,
      inputSchema: ADVANCE_NATIVE_STAGE_SCHEMA,
    },
    (input) => writeClient.submitProposal('advance_native_stage', input),
  );
}

export function registerNativeStageExecutionTools(
  server: McpServer,
  read: RepoReader,
  settings: Settings,
): void {
  server.registerTool(
    'advance_native_stage',
    {
      title: 'Execute or advance the next native InDesign workflow stage',
      description:
        'Advance one native stage (native_compose, native_reflow, native_image_qc, native_toc_convergence, native_proof_render, three_way_revision) using the shared core and single-writer lease. Fails closed if the native InDesign host is unavailable. Never approves publication.',
      annotations: proposalHints,
      inputSchema: ADVANCE_NATIVE_STAGE_SCHEMA,
    },
    async (input) => {
      try {
        const {
          expectedDigest,
          stage,
          allowLaunch,
          nativeDocumentId,
          nativeDocumentPath,
          minimumPpi,
          retouchedLayoutFileId,
          retouchedLayoutSha256,
          ...selection
        } = input;
        const result = await advanceNativeStage(settings.root, await read(), selection, {
          expectedDigest,
          stage,
          allowLaunch,
          nativeDocumentId,
          nativeDocumentPath,
          minimumPpi,
          retouchedLayoutFileId,
          retouchedLayoutSha256,
        });
        return bounded({
          projectId: selection.projectId,
          runRef: selection.runRef,
          stage: result.stage,
          record: result.record,
          nextStage: result.nextStage,
          publicationApproved: false,
          printReady: false,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}
