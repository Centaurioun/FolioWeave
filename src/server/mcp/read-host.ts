import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createReadOnlyMcpServer } from './read-adapter.ts';
import { createReadQueryService } from './read-service.ts';
import type { ReadBinding, ReadSnapshotSource } from './read-contract.ts';
import type { createReadSessionAuthority } from './read-session-authority.ts';

/** Connect one host-authenticated read session to a host-supplied transport.
 * This factory does not issue credentials or register a production endpoint.
 */
export async function createReadOnlyMcpHostSession(options: {
  authority: ReturnType<typeof createReadSessionAuthority>;
  credential: string;
  binding: ReadBinding;
  source: ReadSnapshotSource;
  transport: Transport;
}): Promise<{ close(): Promise<void> }> {
  const client = createReadQueryService({
    binding: options.binding,
    channel: options.authority.channel(options.credential),
    source: options.source,
  });
  const server = createReadOnlyMcpServer(client);
  await server.connect(options.transport);
  return { close: () => server.close() };
}
