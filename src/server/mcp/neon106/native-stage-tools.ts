import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ProposalHash,
  ProposalId,
  RelativeNativeArtifactRef,
} from '../../../../packages/contracts/src/agent-proposals.ts';
import { evaluateLiveNativeBridgeStatus } from '../../../../packages/native-bridge/src/live-bridge-status.ts';
import { localDraftWriterRunning } from '../../agent-proposal-store.ts';
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import {
  inspectNativeImageQc,
  inspectNativeStages,
  inspectNativeTocAndFolios,
  inspectThreeWayRevision,
} from '../../production/neon106/native-stage-inspector.ts';
import { prepareNativeStageProposal } from '../../production/neon106/native-run-stages.ts';
import { NATIVE_RUN_STEPS } from '../../production/neon106/run-storage.ts';
import { RunSelection } from '../../production/run.ts';
import type { Settings } from '../../production/issue.ts';
import type { ProjectRepository } from '../../repository.ts';
import { proposalHints, type registerAgentProposals } from '../agent-proposals.ts';
import { bounded, failure, readHints } from '../production-responses.ts';
import { isExplicitAutoLocalMode } from '../standalone-auto-writer.ts';

type RepoReader = () => Promise<ProjectRepository>;
type ProposalSubmitter = ReturnType<typeof registerAgentProposals>;

const ADVANCE_NATIVE_STAGE_SCHEMA = RunSelection.extend({
  requestKey: z.string().uuid().optional(),
  expectedDigest: ProposalHash.optional(),
  stage: z.enum(NATIVE_RUN_STEPS).optional(),
  allowLaunch: z.boolean().default(false),
  nativeDocumentId: z.union([z.number().int().positive(), z.string().trim().min(1).max(160)]).optional(),
  nativeDocumentPath: RelativeNativeArtifactRef.nullable().optional(),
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

export function registerNativeStageExecutionTools(
  server: McpServer,
  read: RepoReader,
  settings: Settings,
  submit: ProposalSubmitter,
): void {
  server.registerTool(
    'advance_native_stage',
    {
      title: 'Propose advancing the next native InDesign workflow stage',
      description:
        'Validate stage digest and contained document reference, then submit a pending native stage execution proposal for explicit operator approval in the local daemon. Never invokes osascript or mutates Adobe InDesign directly from MCP. Never approves publication.',
      annotations: proposalHints,
      inputSchema: ADVANCE_NATIVE_STAGE_SCHEMA,
    },
    async (input) => {
      try {
        const {
          requestKey,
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
        const prepared = await prepareNativeStageProposal(settings.root, await read(), selection, {
          stage,
          expectedDigest,
        });
        const response = await submit(requestKey ?? randomUUID(), {
          kind: 'advance_native_stage',
          projectId: selection.projectId,
          runRef: selection.runRef,
          stage: prepared.stage,
          expectedDigest: prepared.expectedDigest,
          allowLaunch,
          ...(nativeDocumentId !== undefined ? { nativeDocumentId } : {}),
          ...(nativeDocumentPath !== undefined ? { nativeDocumentPath } : {}),
          ...(minimumPpi !== undefined ? { minimumPpi } : {}),
          ...(retouchedLayoutFileId !== undefined ? { retouchedLayoutFileId } : {}),
          ...(retouchedLayoutSha256 !== undefined ? { retouchedLayoutSha256 } : {}),
        });
        if (response.isError) return response;
        const receipt = JSON.parse(response.content[0]!.text) as {
          requestId: string;
          state: string;
          requiresPairedEditor?: boolean;
          expiresInMinutesAtCreation?: number;
        };
        return bounded({
          projectId: selection.projectId,
          runRef: selection.runRef,
          stage: prepared.stage,
          expectedDigest: prepared.expectedDigest,
          requestId: receipt.requestId,
          state: receipt.state,
          requiresOperatorApproval: true,
          proposal: receipt,
          next: 'inspect_native_stages',
          publicationApproved: false,
          printReady: false,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}
