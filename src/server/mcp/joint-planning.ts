import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { issue, IssueKey, Window, windowOf } from '../production/issue.ts';
import {
  evaluateJointIssuePlan,
  jointPlanErrorCode,
  JointPlanRequestSchema,
  type JointPlanAlternativeCost,
} from '../production/joint-planner.ts';
import type { ProjectRepository } from '../repository.ts';
import { proposalReply } from './agent-proposals.ts';
import { bounded, failure, readHints } from './production-responses.ts';

const Input = JointPlanRequestSchema.extend({ ...IssueKey.shape, ...Window }).strict();

// The full projection contains editorial labels, arbitrary notes and source identities.
// Only expose model-independent numeric placement facts and generated rule descriptions.
function summary({ placements, conflicts, ...cost }: JointPlanAlternativeCost) {
  return {
    ...cost,
    placedArticleCount: placements.length,
    conflictCount: conflicts.length,
    conflicts: conflicts.slice(0, 5).map(({ code, page, position, conflictingRules, suggestedResolution }) =>
      ({ code, page, position, conflictingRules, suggestedResolution })),
  };
}

function jointPreview(repo: ProjectRepository, input: z.infer<typeof Input>) {
  const plan = issue(repo, input);
  const { projectId, offset, expectedSnapshot, ...constraints } = input;
  const evaluation = evaluateJointIssuePlan(repo, projectId, constraints);
  const {
    planId, planVersion, budget, reservedPageCount, advertisementPageCount, coverPageCount,
    recommendedScenario, evidence, nativeLayoutVerified, publicationApproved, designDnaBundleSha256,
  } = evaluation;
  const alternatives = evaluation.alternatives.map(summary);
  const rows = evaluation.savedSchedule.placements.map(({ position }) => ({
    position,
    ...Object.fromEntries(evaluation.alternatives.map(alt => {
      const placed = alt.placements.find(row => row.position === position);
      return [alt.scenario, placed ?? null];
    })),
  }));
  return bounded({
    projectId, planId, planVersion, budget, reservedPageCount, advertisementPageCount, coverPageCount,
    recommendedScenario, evidence, nativeLayoutVerified, publicationApproved, designDnaBundleSha256,
    alternatives,
    ...windowOf(rows, { offset, expectedSnapshot }, [plan, constraints, designDnaBundleSha256, alternatives]),
  });
}

export function registerJointPlanning(server: McpServer, read: () => Promise<ProjectRepository>) {
  server.registerTool('evaluate_joint_issue_plan', {
    title: 'Compare three issue schedules and page costs',
    description:
      'Read the saved plan without deferrals. Use one-based physical pages and include each fixed PDF slot in reservedPages. ' +
      'End anchors keep planned slots until native measurement. Each continuationRoomPages estimate holds other starts fixed. ' +
      'Review up to five conflicts per scenario. Use nextOffset and expectedSnapshot for subsequent positions. No native fit or approval.',
    annotations: readHints,
    inputSchema: Input,
  }, async input => {
    try {
      return jointPreview(await read(), input);
    } catch (error) {
      const code = jointPlanErrorCode(error);
      return code === 'JOINT_PLANNER_FAILED' ? failure(error) : proposalReply(code, true);
    }
  });
}
