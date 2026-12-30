import { proposalReply } from './agent-proposals.ts';
import { IssueError } from '../production/issue.ts';
export const readHints = {readOnlyHint:true,destructiveHint:false,openWorldHint:false};
export function bounded(value:unknown) {
  const result = proposalReply(value);
  return Buffer.byteLength(result.content[0].text)>24576 ? proposalReply('NARROW_SELECTION',true) : result;
}
export function failure(error:unknown) {
  return proposalReply(error instanceof IssueError ? error.message : 'PRODUCTION_INPUT_UNAVAILABLE',true);
}
