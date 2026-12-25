import { test as base, expect } from '@playwright/test';
import { startIsolatedAppServer, type IsolatedAppServer } from './isolated-app.ts';

type WorkerFixtures = {
  isolatedServer: IsolatedAppServer;
};

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export const test = base.extend<{}, WorkerFixtures>({
  isolatedServer: [
    async ({}, use) => {
      const server = await startIsolatedAppServer();
      try {
        await use(server);
      } finally {
        await server.stop();
      }
    },
    { scope: 'worker', auto: true },
  ],
  baseURL: async ({ isolatedServer }, use) => {
    await use(isolatedServer.baseURL);
  },
});

export { expect };
export type { Locator, Page } from '@playwright/test';
