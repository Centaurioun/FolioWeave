import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LEGACY_STDIO_OPT_IN_ENV_VAR, startStdioMcpServer } from '../../src/server/mcp/stdio.ts';

// Synthetic workspaces may already have authority storage. Keep the host
// unavailable even on a machine with a running InDesign installation.
export async function callManualNativeStage(root: string, args: Record<string, unknown>) {
  const [clientTransport, transport] = InMemoryTransport.createLinkedPair();
  const env = {
    FOLIOWEAVE_DATA_DIR: root,
    FOLIOWEAVE_LOCAL_MODE: 'manual',
    FOLIOWEAVE_AGENT_PROPOSALS: '1',
    [LEGACY_STDIO_OPT_IN_ENV_VAR]: '1',
  };
  const { server } = await startStdioMcpServer({ env, transport });
  const client = new Client({ name: 'm7-manual-native', version: '1.0.0' });
  try {
    await client.connect(clientTransport);
    return await client.callTool({ name: 'advance_native_stage', arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}
