import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { projectRepository } from '../repository.ts';
import { createFolioWeaveMcpServer } from './server.ts';

await projectRepository.ensureInitialized();
const server = createFolioWeaveMcpServer(projectRepository);
await server.connect(new StdioServerTransport());
