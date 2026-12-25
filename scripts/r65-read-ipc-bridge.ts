import { runReadIpcBridge } from '../src/server/mcp/read-ipc-bridge.ts';
import { ReadIpcClientConfigSchema } from '../src/server/mcp/read-ipc-contract.ts';

async function main() {
  const raw = process.env.FW_READ_IPC_CONFIG;
  if (!raw || Buffer.byteLength(raw, 'utf8') > 4096) throw new Error('Invalid configuration');
  const config = ReadIpcClientConfigSchema.parse(JSON.parse(raw));
  await runReadIpcBridge(config);
}

main().catch(() => {
  // Errors from parsing or authentication may contain private configuration.
  process.stderr.write('FolioWeave read IPC bridge failed\n');
  process.exitCode = 1;
});
