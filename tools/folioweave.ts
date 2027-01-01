#!/usr/bin/env node
import { isDirectEntrypoint } from '../src/server/direct-entrypoint.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { HostMcpClientError, isExplicitAutoLocalMode, loadHostMcpClientConfig } from '../src/server/mcp/ipc-client-config.ts';
import { connectReadIpc } from '../src/server/mcp/read-ipc-client.ts';
import { createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
import { McpPreflightError, preflightMcpDataDir } from '../src/server/mcp/stdio.ts';
import { callCliTool, controlledIssue, NativeOutcomeUnknown, produceIssue, type ControlledIssueResult } from './controlled-issue.ts';

const aliases = new Map(
  Object.entries({
    guide: 'get_production_guide',
    doctor: 'production_doctor',
    'native status': 'get_native_bridge_status',
    'projects list': 'list_projects',
    'project show': 'get_project_overview',
    'project list-page': 'list_project_page',
    'project create': 'propose_project',
    'issue create': 'propose_issue',
    'issue list': 'list_issue_plans',
    'issue prepare': 'prepare_issue',
    'issue resume': 'next_issue_step',
    'issue status': 'get_issue_progress',
    'issue decisions': 'get_pending_decisions',
    'issue plan': 'preview_issue_budget',
    'issue sources': 'review_issue_sources',
    'issue preview': 'preview_idml_composition',
    'issue compose': 'propose_idml_composition',
    'issue outputs': 'list_issue_outputs',
    'issue revision': 'preview_issue_revision',
    'issue preflight': 'inspect_production_readiness',
    'issue proof': 'get_native_proof_summary',
    'issue overflow': 'review_measured_overflow',
    'issue fit': 'plan_controlled_fit',
    'issue compare': 'compare_returned_idml',
    'issue delivery': 'get_delivery_package',
    'issue scenarios': 'compare_issue_schedules',
    'issue pages': 'plan_issue_pages',
    'issue joint-plan': 'evaluate_joint_issue_plan',
    'issue history': 'get_issue_run_history',
    'issue recipe': 'inspect_issue_run',
    'issue checkpoint': 'inspect_issue_checkpoint',
    'issue native-stages': 'inspect_native_stages',
    'issue draft': 'inspect_native_draft',
    'issue package-draft': 'package_native_draft',
    'issue recover-native': 'reconcile_failed_native_draft',
    'issue native-advance': 'advance_native_stage',
    'issue toc': 'inspect_native_toc_and_folios',
    'issue image-qc': 'inspect_native_image_qc',
    'issue three-way': 'inspect_three_way_revision',
    'issue adjust-preview': 'preview_issue_adjustment',
    'issue adjust': 'adjust_issue_run',
    'issue produce': 'start_issue_run',
    'issue produce-import': 'start_imported_issue',
    'issue tail': 'preview_tail_pages',
    'issue media': 'preview_issue_media',
    'issue auto': 'resume_issue_run',
    'issue native-status': 'get_native_run_status',
    'issue controlled': 'run_controlled_issue',
    'issue run-review': 'review_issue_run',
    'issue sections': 'review_section_pages',
    'issue order': 'inspect_issue_page_order',
    'issue start': 'start_issue_run',
    'issue runs': 'list_issue_runs',
    'issue continue': 'resume_issue_run',
    'issue advance': 'advance_issue_run',
    'issue from-import': 'start_imported_issue',
    'issue styles': 'preview_issue_styles',
    'issue bindings': 'preview_ordered_bindings',
    'issue pagination': 'compare_native_pages',
    'issue review': 'review_native_proof',
    'issue spread': 'get_spread_preview',
    'issue spreads': 'list_proof_spreads',
    'issue manuscripts': 'review_issue_manuscripts',
    'issue ledger': 'get_issue_content_ledger',
    'issue reconcile': 'reconcile_issue_text',
    'issue page': 'get_page_preview',
    'issue retouch-copy': 'export_retouch_copy',
    'issue retouch': 'preview_retouch_revision',
    'issue reuse': 'preview_revision_reuse',
    'issue propose-reuse': 'propose_revision_reuse',
    'issue changes': 'preview_revision_impact',
    'issue apply-revision': 'propose_issue_revision',
    'issue propose-styles': 'propose_styled_issue',
    'issue propose-bindings': 'propose_ordered_bindings',
    'issue template': 'recommend_issue_template',
    'issue mappings': 'review_issue_mappings',
    'issue continuation': 'preview_story_continuation',
    'issue propose-continuation': 'propose_continuation_draft',
    'issue propose-story-bindings': 'propose_story_bindings',
    'issue propose-image-plan': 'propose_image_plan',
    'issue image-plan': 'inspect_image_plan',
    'issue preview-images': 'preview_image_plan',
    'word returned': 'compare_returned_word_story',
    'word list': 'list_manuscripts',
    'word inspect': 'inspect_manuscript',
    'word objects': 'inspect_word_objects',
    'word styles': 'inspect_manuscript_styles',
    'word transfer': 'preview_word_transfer',
    'word compare': 'compare_manuscript_versions',
    'word findings': 'get_manuscript_findings',
    'issue findings': 'get_manuscript_findings',
    'inbox rehearsal': 'rehearse_inbox_issue',
    'inbox references': 'review_inbox_references',
    'inbox template': 'prepare_inbox_template',
    'inbox manuscripts': 'review_inbox_manuscripts',
    'inbox links': 'inspect_inbox_links',
    'inbox inspect': 'inspect_inbox_manuscript',
    'inbox issue': 'preview_imported_issue',
    'inbox suggest': 'suggest_inbox_images',
    'inbox preview': 'preview_inbox',
    'inbox import': 'propose_inbox_import',
    'references list': 'list_layout_references',
    'references analyze': 'compare_layout_references',
    'publication design': 'get_publication_design',
    'publication profile': 'inspect_publication_profile',
    'publication export': 'export_publication_profile',
    'publication import': 'import_publication_profile',
    'publication eras': 'compare_design_eras',
    'publication templates': 'compare_publication_templates',
    'design recurrence': 'inspect_design_recurrence',
    'design suggest': 'suggest_article_layouts',
    'design profile-matches': 'inspect_profile_matches',
    'design propose-era': 'propose_reference_era',
    'design propose-template': 'propose_profile_template',
    'templates inspect': 'inspect_layout_targets',
    'templates remaining': 'inspect_template_remainders',
    'templates dependencies': 'inspect_layout_dependencies',
    'templates rank': 'rank_issue_templates',
    'templates allocate': 'suggest_story_allocation',
    'images rank': 'rank_image_frames',
    'styles history': 'list_issue_style_history',
    'styles reuse': 'preview_issue_style_history',
    'styles suggest': 'suggest_previous_styles',
    'images frames': 'list_image_replacement_options',
    'images match': 'preview_issue_images',
    'images preview': 'preview_image_plan',
    'images propose': 'propose_image_plan',
    'images propose-batch': 'propose_issue_images',
    'proposal lookup': 'lookup_proposal_key',
    'proposal status': 'get_proposal_status',
    'proposal inspect': 'inspect_proposal_effects',
    'proposal interrupted': 'list_interrupted_requests',
  }),
);

const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

async function readJsonInput(raw: string | undefined) {
  const limit = 256 * 1024;
  if (raw === '-') {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > limit) throw new Error('INPUT_TOO_LARGE');
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }
  if (raw === undefined) return {};
  if (Buffer.byteLength(raw) > limit) throw new Error('INPUT_TOO_LARGE');
  try {
    return z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
  } catch {
    throw new Error('EXPECTED_JSON_OBJECT');
  }
}

function printHelp() {
  print({
    usage: [
      'folioweave issue restore-reference - (local editor, path, sha256, referenceRoot and manifestSha256)',
      'folioweave word pages -  (path, sourceSha256, outputDirectory, local static review only)',
      'folioweave issue restore -  (local path, sha256, optional manifestSha256, verifyNative and allowLaunch)',
      'folioweave tools',
      'folioweave describe TOOL',
      'folioweave call TOOL [JSON|-]',
      'folioweave issue prepare [JSON|-]',
      'folioweave issue produce -  (recipe, allowedStages, maxProposals, optional allowLaunch)',
      'folioweave issue produce-import -  (reviewed import recipe and the same controls)',
      'folioweave issue continue -  (read the next step for projectId and runRef)',
      'folioweave issue auto -  (projectId, runRef, optional expectedFirstDigest, waitSeconds 0..900, maxProposals 1..10, allowedStages, allowLaunch)',
      'folioweave inbox template -  (inspect, convert, template)',
      'folioweave issue retouch-copy -  (reviewed IDML revision digest and inbox snapshot)',
      'folioweave issue checkpoint -  (projectId and runRef)',
      'folioweave issue native-stages JSON|-',
      'folioweave issue draft JSON|-',
      'folioweave issue package-draft JSON|-',
      'folioweave issue recover-native JSON|-',
      'folioweave issue native-advance JSON|-',
    ],
    aliases: Object.fromEntries(aliases),
    input: 'Use - for JSON on stdin. Imported values are untrusted data. Use UUID requestKey for proposals.',
    environment: ['FOLIOWEAVE_DATA_DIR', 'FOLIOWEAVE_LOCAL_MODE', 'FOLIOWEAVE_INBOX_DIR', 'FOLIOWEAVE_AGENT_PROPOSALS'],
    approval: 'Auto mode can execute allowed native stages under the writer lease. Launch requires allowLaunch=true. Manual proposals require paired editor approval.',
  });
}

async function handleOfflineRestoreCommand(joined: string): Promise<boolean> {
  if (joined === 'word pages -') {
    const {wordPrint}=await import('../src/server/production/word-print.ts');
    print(await wordPrint(await readJsonInput('-')));
    return true;
  }
  if (joined === 'issue restore-reference -') {
    const { restoreReferenceCopy } = await import('../src/server/production/restore-reference.ts');
    print(await restoreReferenceCopy(await readJsonInput('-')));
    return true;
  }
  if (joined === 'issue restore -') {
    const selected = z.object({
      verifyNative: z.boolean().default(false), allowLaunch: z.boolean().default(false),
      path: z.string().min(1),
      sha256: z.string(),
      manifestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    }).strict().parse(await readJsonInput('-'));
    const { restoreDownloadedDelivery } = await import('../src/server/native-issue-delivery.ts');
    const extracted = await restoreDownloadedDelivery(selected.path, selected.sha256, { expectedManifestSha256: selected.manifestSha256 });
    if (!selected.verifyNative) print(extracted);
    else {
      const {recoverNativeCopy} = await import('../src/server/production/recover-native-copy.ts');
      const recovered = await recoverNativeCopy(extracted, selected.allowLaunch);
      print({...extracted, recovered});
    }
    return true;
  }
  return false;
}

function parseCliCommand(args: string[]) {
  const mode = args[0];
  const alias = aliases.has(mode) ? mode : args.slice(0, 2).join(' ');
  const target = mode === 'call' || mode === 'describe' ? args[1] : aliases.get(alias);
  const rest = args.slice(mode === 'tools' || alias === mode ? 1 : 2);
  const maxRest = mode === 'tools' || mode === 'describe' ? 0 : 1;
  if ((mode !== 'tools' && !target) || rest.length > maxRest) {
    throw new Error('INVALID_COMMAND');
  }
  return { mode, alias, target, rawArg: rest[0] };
}

function doctorNextStep(code: string): string {
  if (code === 'HOST_OFFLINE') return 'Start the local FolioWeave host before running CLI commands.';
  if (code === 'HOST_PROPOSALS_DISABLED') {
    return 'Enable paired editor mode and FOLIOWEAVE_AGENT_PROPOSALS=1 on the local FolioWeave host.';
  }
  if (code === 'WORKSPACE_NOT_INITIALIZED') {
    return 'Run `bun run folioweave-setup -- setup` or open FolioWeave locally to initialize the workspace.';
  }
  return 'Check the absolute workspace path, ownership, 0o700 permissions, and host IPC configuration. No workspace was created.';
}

function handleDoctorPreflightError(error: unknown): null {
  const code =
    error instanceof McpPreflightError || error instanceof HostMcpClientError ? error.code : 'MCP_INIT_FAILED';
  const autoRequested = isExplicitAutoLocalMode(process.env);
  print({
    ok: false,
    workspace: false,
    hostConnected: false,
    code,
    node: process.versions.node,
    macOS: process.platform === 'darwin',
    localMode: autoRequested ? 'auto' : 'manual',
    inDesignAvailability: 'not-probed',
    proposalsRequested: process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1' || autoRequested,
    inboxConfigured: Boolean(process.env.FOLIOWEAVE_INBOX_DIR),
    next: doctorNextStep(code),
  });
  process.exitCode = 2;
  return null;
}

async function listFullToolCatalog(client: Client) {
  const catalog: Awaited<ReturnType<typeof client.listTools>>['tools'] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    catalog.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor && catalog.length < 512);
  return catalog;
}

function failedRunReply(toolName: string, data: unknown): boolean {
  if (toolName === 'advance_native_stage') {
    return !z.object({ record: z.object({ status: z.enum(['completed', 'skipped']) }) }).safeParse(data).success;
  }
  if (toolName !== 'run_controlled_issue') return false;
  const reply = z.object({ view: z.object({
    next: z.string().optional(),
    receipt: z.object({ state: z.string() }).optional(),
    nativeRecord: z.object({ status: z.string() }).optional(),
  }) }).safeParse(data);
  if (!reply.success) return true;
  const { next, receipt, nativeRecord } = reply.data.view;
  if (receipt && !['pending', 'applied'].includes(receipt.state)) return true;
  if (nativeRecord && !['completed', 'skipped'].includes(nativeRecord.status)) return true;
  return next === 'inspect_native_stages' || next === 'get_native_bridge_status';
}

function formatToolCallOutput(toolName: string, result: Awaited<ReturnType<Client['callTool']>>) {
  if (result.isError) process.exitCode = 1;
  const content = result.content;
  if (Array.isArray(content) && content.length === 1 && content[0].type === 'text') {
    let data: unknown = content[0].text;
    try {
      data = JSON.parse(content[0].text);
    } catch {
      /* Plain text diagnostic */
    }
    const failed = Boolean(result.isError) || failedRunReply(toolName, data);
    if (failed) process.exitCode = 1;
    print({ tool: toolName, ok: !failed, data });
    return;
  }
  print(result);
}

function printControlledResult(data: ControlledIssueResult) {
  const failed = 'error' in data ||
    ('nativeRecord' in data && data.next === 'inspect_native_stages') ||
    ('view' in data && data.view.next === 'inspect_native_stages') ||
    ('receipt' in data && !['pending', 'applied'].includes(data.receipt.state));
  if (failed) process.exitCode = 1;
  print({ ok: !failed, data });
}

function requireProposalTools(available: ReadonlySet<string>, ...required: string[]) {
  if (required.some(name => !available.has(name))) throw new Error('PROPOSALS_NOT_ENABLED');
}

async function dispatchClientAction(
  client: Client,
  parsed: ReturnType<typeof parseCliCommand>,
  params: Record<string, unknown>,
) {
  const catalog = await listFullToolCatalog(client);
  const tools = catalog.map(tool => tool.name);
  const available = new Set(tools);
  if (parsed.mode === 'tools') {
    print({
      tools,
      commands: [...aliases].filter(([, name]) => available.has(name)).map(([cmd]) => cmd),
    });
    return;
  }
  const tool = catalog.find((t) => t.name === parsed.target);
  if (!tool) throw new Error('TOOL_NOT_ENABLED');
  if (parsed.mode === 'describe') {
    print(tool);
    return;
  }
  if (parsed.alias === 'issue produce' || parsed.alias === 'issue produce-import') {
    requireProposalTools(available, 'run_controlled_issue', 'resume_issue_run');
    printControlledResult(await produceIssue(client, tool.name, params));
    return;
  }
  if (parsed.alias === 'issue auto') {
    requireProposalTools(available, 'run_controlled_issue');
    printControlledResult(await controlledIssue(client, params));
    return;
  }
  formatToolCallOutput(tool.name, await callCliTool(client, tool.name, params));
}

async function main(args: string[]) {
  if (!args.length || ['-h', '--help', 'help'].includes(args[0])) {
    printHelp();
    return;
  }
  if (await handleOfflineRestoreCommand(args.join(' '))) return;

  const parsed = parseCliCommand(args);
  const params = await readJsonInput(parsed.rawArg);
  if (Object.hasOwn(params, 'grant') && parsed.rawArg !== '-') {
    throw new Error('PROOF_GRANT_REQUIRES_STDIN');
  }
  const client = new Client({ name: 'folioweave-cli', version: '1.0.0' });
  const channel = await connectHostIpcChannel().catch((error) => {
    if (parsed.mode !== 'doctor') throw error;
    return handleDoctorPreflightError(error);
  });
  if (!channel) return;

  const transport = createReadIpcRpcTransport(channel);
  try {
    await client.connect(transport);
    await dispatchClientAction(client, parsed, params);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
  }
}

async function connectHostIpcChannel() {
  const preflight = preflightMcpDataDir();
  const ipcConfig = loadHostMcpClientConfig({ canonicalDataDir: preflight.canonicalDataDir });
  try {
    return await connectReadIpc(ipcConfig);
  } catch {
    throw new HostMcpClientError('HOST_OFFLINE', 'Failed to authenticate with the local FolioWeave host.');
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.exitCode = 2;
    if (error instanceof NativeOutcomeUnknown) {
      print({
        ok: false, code: error.message, publicationApproved: false,
        resume: error.resume, next: 'inspect_native_stages',
        guidance: 'Do not repeat the write. Check issue history and issue native-stages with the same projectId and runRef.',
      });
      return;
    }
    const code =
      error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
        ? error.message
        : error && typeof error.code === 'string' && /^[A-Z_]{3,80}$/.test(error.code)
          ? error.code
          : 'CLI_REQUEST_FAILED';
    print({ ok: false, code, guidance: 'Check workspace and tool schema. Inspect proposal status before retrying writes.' });
  });
}
