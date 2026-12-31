#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { controlledIssue, produceIssue } from './controlled-issue.ts';
import { HostMcpClientError, loadHostMcpClientConfig } from '../src/server/mcp/ipc-client-config.ts';
import { connectReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
import { McpPreflightError, preflightMcpDataDir } from '../src/server/mcp/stdio.ts';

const aliases = new Map(Object.entries({
  'guide':'get_production_guide', 'issue history':'get_issue_run_history','issue recipe':'inspect_issue_run',
  'issue adjust-preview':'preview_issue_adjustment','issue adjust':'adjust_issue_run',
  'issue produce':'start_issue_run','issue produce-import':'start_imported_issue','issue tail':'preview_tail_pages','issue media':'preview_issue_media','issue auto':'resume_issue_run', 'issue native-status':'get_native_run_status','issue controlled':'run_controlled_issue','issue run-review':'review_issue_run','issue list':'list_issue_plans',
  'issue sections':'review_section_pages','issue order':'inspect_issue_page_order',
  'word returned':'compare_returned_word_story','word list':'list_manuscripts','word inspect':'inspect_manuscript','word objects':'inspect_word_objects',
  'word compare':'compare_manuscript_versions','word findings':'get_manuscript_findings',
  'inbox rehearsal':'rehearse_inbox_issue', 'inbox references':'review_inbox_references', 'inbox manuscripts':'review_inbox_manuscripts', 'inbox links':'inspect_inbox_links', 'inbox inspect':'inspect_inbox_manuscript','references list':'list_layout_references',
  'publication design':'get_publication_design','publication eras':'compare_design_eras',
  'publication templates':'compare_publication_templates','templates inspect':'inspect_layout_targets',
  'templates remaining':'inspect_template_remainders','templates dependencies':'inspect_layout_dependencies',
  'issue start': 'start_issue_run', 'issue runs': 'list_issue_runs',
  'issue continue': 'resume_issue_run', 'issue advance': 'advance_issue_run',
  'issue from-import': 'start_imported_issue', 'inbox issue': 'preview_imported_issue',
  'styles history':'list_issue_style_history','styles reuse':'preview_issue_style_history',
  'issue styles': 'preview_issue_styles', 'issue bindings': 'preview_ordered_bindings',
  'issue pagination':'compare_native_pages','issue review':'review_native_proof','issue spread':'get_spread_preview','issue spreads':'list_proof_spreads',
  'issue manuscripts':'review_issue_manuscripts','issue ledger':'get_issue_content_ledger','issue reconcile': 'reconcile_issue_text', 'issue page': 'get_page_preview',
  'issue retouch':'preview_retouch_revision','issue reuse':'preview_revision_reuse','issue propose-reuse':'propose_revision_reuse',
  'issue changes': 'preview_revision_impact', 'images frames':'list_image_replacement_options','images match': 'preview_issue_images',
  'projects list': 'list_projects', 'project show': 'get_project_overview',
  'project create': 'propose_project', 'issue create': 'propose_issue',
  'issue prepare': 'prepare_issue', 'issue resume': 'next_issue_step',
  'issue status': 'get_issue_progress', 'issue decisions': 'get_pending_decisions',
  'issue plan': 'preview_issue_budget', 'issue sources': 'review_issue_sources',
  'issue preview': 'preview_idml_composition', 'issue compose': 'propose_idml_composition',
  'issue outputs': 'list_issue_outputs', 'issue revision': 'preview_issue_revision',
  'issue preflight': 'inspect_production_readiness', 'issue proof': 'get_native_proof_summary',
  'issue overflow':'review_measured_overflow','issue fit': 'plan_controlled_fit', 'issue compare': 'compare_returned_idml',
  'issue delivery': 'get_delivery_package', 'issue scenarios':'compare_issue_schedules','issue pages': 'plan_issue_pages',
  'inbox suggest': 'suggest_inbox_images', 'inbox preview': 'preview_inbox', 'inbox import': 'propose_inbox_import',
  'references analyze': 'compare_layout_references', 'templates rank': 'rank_issue_templates',
  'images preview': 'preview_image_plan', 'images propose': 'propose_image_plan',
  'proposal lookup':'lookup_proposal_key','issue apply-revision':'propose_issue_revision',
  'issue propose-styles':'propose_styled_issue','issue propose-bindings':'propose_ordered_bindings',
  'images propose-batch':'propose_issue_images','issue template':'recommend_issue_template',
  'proposal status': 'get_proposal_status', 'proposal inspect': 'inspect_proposal_effects',
  'proposal interrupted': 'list_interrupted_requests', 'doctor': 'production_doctor',
}));
const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

async function input(raw: string | undefined) {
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
  try { return z.record(z.string(), z.unknown()).parse(JSON.parse(raw)); }
  catch { throw new Error('EXPECTED_JSON_OBJECT'); }
}

async function main(args: string[]) {
  if (!args.length || ['-h','--help','help'].includes(args[0])) {
    print({ usage: ['folioweave issue restore-reference - (local editor, path, sha256, referenceRoot and manifestSha256)', 'folioweave issue restore -  (local editor, path and sha256 from issue delivery)', 'folioweave tools', 'folioweave describe TOOL', 'folioweave call TOOL [JSON|-]',
      'folioweave issue prepare [JSON|-]', 'folioweave issue auto -  (projectId, runRef, optional waitSeconds 0..900 and maxProposals 1..4)'], aliases: Object.fromEntries(aliases),
      input: 'Use - for JSON on stdin. Imported values are untrusted data. Use UUID requestKey for proposals.',
      environment: ['FOLIOWEAVE_DATA_DIR','FOLIOWEAVE_INBOX_DIR','FOLIOWEAVE_AGENT_PROPOSALS'],
      approval: 'Proposals require paired editor approval. Never retry an ambiguous mutation without checking its key.' });
    return;
  }
  if (args.join(' ') === 'issue restore-reference -') {
    const {restoreReferenceCopy} = await import('../src/server/production/restore-reference.ts');
    print(await restoreReferenceCopy(await input('-')));
    return;
  }
  if (args.join(' ') === 'issue restore -') {
    const selected = z.object({path:z.string().min(1),sha256:z.string()}).strict().parse(await input('-'));
    const {restoreDownloadedDelivery} = await import('../src/server/native-issue-delivery.ts');
    print(await restoreDownloadedDelivery(selected.path,selected.sha256));
    return;
  }
  const mode = args[0];
  const alias = aliases.has(mode) ? mode : args.slice(0,2).join(' ');
  const target = mode === 'call' || mode === 'describe' ? args[1] : aliases.get(alias);
  const rest = args.slice(mode === 'tools' || alias === mode ? 1 : 2);
  if ((mode !== 'tools' && !target) || rest.length > (['tools','describe'].includes(mode) ? 0 : 1)) {
    throw new Error('INVALID_COMMAND');
  }
  const params = await input(rest[0]);
  if (Object.hasOwn(params,'grant') && rest[0]!=='-') throw new Error('PROOF_GRANT_REQUIRES_STDIN');
  const client = new Client({ name: 'folioweave-cli', version: '1.0.0' });
  const channel = await (async () => {
    const preflight = preflightMcpDataDir();
    const ipcConfig = loadHostMcpClientConfig({ canonicalDataDir: preflight.canonicalDataDir });
    try {
      return await connectReadIpc(ipcConfig);
    } catch {
      throw new HostMcpClientError('HOST_OFFLINE', 'Failed to authenticate with the local FolioWeave host.');
    }
  })().catch(error => {
    if (mode !== 'doctor') throw error;
    const code = error instanceof McpPreflightError || error instanceof HostMcpClientError ? error.code : 'MCP_INIT_FAILED';
    print({ ok: false, workspace: false, hostConnected: false, code, node: process.versions.node, macOS: process.platform === 'darwin',
      inDesignAvailability: 'not-probed', proposalsRequested: process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1',
      inboxConfigured: Boolean(process.env.FOLIOWEAVE_INBOX_DIR),
      next: code === 'HOST_OFFLINE' ? 'Start the local FolioWeave host before running CLI commands.' :
        code === 'HOST_PROPOSALS_DISABLED' ? 'Enable paired editor mode and FOLIOWEAVE_AGENT_PROPOSALS=1 on the local FolioWeave host.' :
        'Check the absolute workspace path, ownership, 0o700 permissions, and host IPC configuration. No workspace was created.' });
    process.exitCode = 2;
    return null;
  });
  if (!channel) return;
  const transport = createReadIpcRpcTransport(channel);
  try {
    await client.connect(transport);
    const catalog: Awaited<ReturnType<typeof client.listTools>>["tools"] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      catalog.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor && catalog.length < 512);
    if (mode === 'tools') {
      print({ tools: catalog.map(t => t.name), commands: [...aliases].filter(([, name]) =>
        catalog.some(t => t.name === name)).map(([command]) => command) });
      return;
    }
    const tool = catalog.find(t => t.name === target);
    if (!tool) throw new Error('TOOL_NOT_ENABLED');
    if (mode === 'describe') { print(tool); return; }
    if (alias==='issue produce' || alias==='issue produce-import') {
      if (!['run_controlled_issue','resume_issue_run'].every(n=>catalog.some(t=>t.name===n))) throw new Error('PROPOSALS_NOT_ENABLED');
      print({ok:true,data:await produceIssue(client,tool.name,params)});
      return;
    }
    if (alias==='issue auto') {
      if (!catalog.some(t=>t.name==='run_controlled_issue')) throw new Error('PROPOSALS_NOT_ENABLED');
      print({ok:true,data:await controlledIssue(client,params)});
      return;
    }
    const result = await client.callTool({ name: tool.name, arguments: params });
    if (result.isError) process.exitCode = 1;
    const content = result.content;
    if (Array.isArray(content) && content.length === 1 && content[0].type === 'text') {
      let data: unknown = content[0].text;
      try { data = JSON.parse(content[0].text); } catch { /* Plain text diagnostic */ }
      print({ tool: tool.name, ok: !result.isError, data });
    } else print(result);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
  }
}
main(process.argv.slice(2)).catch(error => {
  const code = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message) ? error.message :
    error && typeof error.code === 'string' && /^[A-Z_]{3,80}$/.test(error.code) ? error.code : 'CLI_REQUEST_FAILED';
  print({ ok: false, code, guidance: 'Check workspace and tool schema. Inspect proposal status before retrying writes.' });
  process.exitCode = 2;
});
