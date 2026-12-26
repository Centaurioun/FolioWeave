import { apiFetch } from './local-api-token.ts';

/** Same-origin client for an already paired local operator session. */
type Run = { runId: string };
export interface ExecutionAuthorityRequests {
  'create-run': { scopeRequest: unknown };
  'issue-approval': Run & { expiresInSeconds: number; retirementDigest?: string };
  admit: Run & { approvalId: string; idempotencyKey: string };
  execute: Run & { admissionId: string };
  status: Run;
  retire: Run & { admissionId: string };
  'revoke-approval': Run & { approvalId: string };
  'expire-approval': Run & { approvalId: string };
  'recover-reservation': Run & { reservationId: string };
  'pre-intent-recovery': Run & { reservationId: string };
  'recovery-binding': Run & { reservationId: string };
}

export class ExecutionAuthorityClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly action?: string;

  constructor(status: number, code: string, action?: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.action = action;
  }
}

/** Each call is explicit. In particular, execution is never retried automatically. */
export async function callExecutionAuthority<A extends keyof ExecutionAuthorityRequests, T = unknown>(
  action: A, body: ExecutionAuthorityRequests[A],
): Promise<T> {
  const response = await apiFetch(`/api/operations/execution-authority/${action}`, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json() as { error?: string; action?: string };
  if (!response.ok) throw new ExecutionAuthorityClientError(response.status, result.error ?? 'authority_error', result.action);
  return result as T;
}
