import { defineConfig } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? 4177);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: process.env.E2E_EMPTY_PILOT === '1' ? '**/empty-pilot.pw.ts' : '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  globalTimeout: 8 * 60_000,
  expect: { timeout: 7_500 },
  reporter: 'list',
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  webServer: {
    command: 'tsx tests/e2e/isolated-app.ts',
    url: `${baseURL}/`,
    reuseExistingServer: false,
    timeout: 45_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { E2E_PORT: String(port) },
  },
});
