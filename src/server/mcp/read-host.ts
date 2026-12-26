import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createReadBoundaryTransport } from './read-boundary.ts';
import { createReadOnlyMcpServer } from './read-adapter.ts';
import { createReadQueryService, type ReadSourceWorkGroup } from './read-service.ts';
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
  work?: ReadSourceWorkGroup;
}): Promise<{ close(): Promise<void> }> {
  const client = createReadQueryService({
    binding: options.binding,
    channel: options.authority.channel(options.credential),
    source: options.source,
    work: options.work,
  });
  const server = createReadOnlyMcpServer(client);
  await server.connect(createReadBoundaryTransport(options.transport));
  return { async close() {
    try { await server.close(); }
    finally { await client.close(); }
  } };
}
