import { isWellFormedLocalApiToken } from '../local-api-token.ts';
import { parseCanonicalLoopbackOrigin } from '../request-origin.ts';

export const PROPOSAL_SESSION_TOKEN_HEADER = 'X-FolioWeave-Proposal-Token';
export const PROPOSAL_SESSION_TOKEN_HEADER_LOWER = 'x-folioweave-proposal-token';

export const PROPOSAL_WRITE_TOOLS = [
  'propose_profile_template',
  'propose_reference_era',
  'propose_project',
  'propose_issue',
  'propose_continuation_draft',
  'propose_issue_revision',
  'propose_story_bindings',
  'propose_idml_composition',
  'propose_image_plan',
  'propose_revision_reuse',
  'propose_ordered_bindings',
  'propose_styled_issue',
  'propose_issue_images',
  'propose_inbox_import',
  'advance_issue_run',
  'run_controlled_issue',
  'advance_native_stage',
  'package_native_draft',
  'reconcile_failed_native_draft',
  'export_publication_profile',
  'import_publication_profile',
] as const;

export const RECIPE_WRITE_TOOLS = [
  'start_imported_issue',
  'start_issue_run',
  'adjust_issue_run',
] as const;

export type ProposalWriteToolName = (typeof PROPOSAL_WRITE_TOOLS)[number];
export type RecipeWriteToolName = (typeof RECIPE_WRITE_TOOLS)[number];
export type LoopbackWriteToolName = ProposalWriteToolName | RecipeWriteToolName;

export interface LoopbackWriteReply {
  [x: string]: unknown;
  isError: boolean;
  content: Array<{ type: 'text'; text: string }>;
}

export interface LoopbackWriteClient {
  submitProposal(
    tool: ProposalWriteToolName,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LoopbackWriteReply>;
  saveRecipe(
    tool: RecipeWriteToolName,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LoopbackWriteReply>;
}

export interface CreateLoopbackWriteClientOptions {
  origin: string;
  token: string;
  timeoutMs?: number;
  manualOnly?: boolean;
  fetchImpl?: typeof fetch;
}

function structuredError(code: string): LoopbackWriteReply {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(code) }] };
}

function structuredOk(value: unknown): LoopbackWriteReply {
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function validateStrictLoopbackOrigin(origin: string): string {
  const parsed = parseCanonicalLoopbackOrigin(origin);
  if (!parsed || !/^http:\/\/127\.0\.0\.1:(?:[1-9][0-9]{0,4})$/.test(parsed.origin)) {
    throw new Error('INVALID_LOOPBACK_ORIGIN');
  }
  return parsed.origin;
}

function isAbortSignal(signal: AbortSignal | undefined): signal is AbortSignal {
  return Boolean(signal && typeof signal.aborted === 'boolean');
}

export function createLoopbackWriteClient(options: CreateLoopbackWriteClientOptions): LoopbackWriteClient {
  const origin = validateStrictLoopbackOrigin(options.origin);
  if (!isWellFormedLocalApiToken(options.token)) {
    throw new Error('INVALID_PROPOSAL_SESSION_TOKEN');
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = options.timeoutMs ?? 15_000;

  async function post(
    endpoint: '/api/mcp/proposals' | '/api/mcp/recipes',
    tool: LoopbackWriteToolName,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LoopbackWriteReply> {
    const waitSeconds = typeof payload.waitSeconds === 'number' && Number.isFinite(payload.waitSeconds)
      ? Math.max(0, Math.min(60, payload.waitSeconds))
      : 0;
    const timeoutMs = defaultTimeoutMs + waitSeconds * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (isAbortSignal(signal)) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const response = await fetchFn(`${origin}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          [PROPOSAL_SESSION_TOKEN_HEADER]: options.token,
        },
        body: JSON.stringify(
          options.manualOnly && endpoint === '/api/mcp/proposals'
            ? { tool, payload, manualOnly: true }
            : { tool, payload },
        ),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return structuredError('HOST_LOOPBACK_INVALID_RESPONSE');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return structuredError('HOST_LOOPBACK_INVALID_RESPONSE');
      }
      const body = parsed as { ok?: unknown; result?: unknown; code?: unknown; error?: unknown };
      if (response.ok && body.ok === true && 'result' in body) {
        return structuredOk(body.result);
      }
      const code = typeof body.code === 'string' && body.code.length > 0
        ? body.code
        : typeof body.error === 'string' && body.error.length > 0
          ? body.error
          : response.status === 401
            ? 'PROPOSAL_SESSION_UNAUTHORIZED'
            : response.status === 403
              ? 'AGENT_PROPOSALS_DISABLED'
              : 'HOST_WRITE_REJECTED';
      return structuredError(code);
    } catch {
      return structuredError('HOST_LOOPBACK_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      if (isAbortSignal(signal)) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  return {
    submitProposal(tool, payload, signal) {
      return post('/api/mcp/proposals', tool, payload, signal);
    },
    saveRecipe(tool, payload, signal) {
      return post('/api/mcp/recipes', tool, payload, signal);
    },
  };
}
