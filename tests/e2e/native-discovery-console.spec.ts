import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const pairingSecret = 'e2e-only-synthetic-local-pairing-secret-123456';

async function pair(page: import('@playwright/test').Page) {
  await page.goto('/local-pairing');
  await page.getByLabel('Yerel eşleştirme anahtarı').fill(pairingSecret);
  const response = page.waitForResponse((item) => item.url().endsWith('/api/local-identity/pair'));
  await page.getByRole('button', { name: 'Bu tarayıcıyı eşleştir' }).click();
  expect((await response).status()).toBe(200);
}

async function openConsole(page: import('@playwright/test').Page) {
  await pair(page);
  await page.goto('/native-discovery');
  await expect(page.getByRole('heading', { name: 'Stage 0 Discovery Operator Console' })).toBeVisible();
  await expect(page.getByText('Owner browser session established')).toBeVisible();
}

test('console never issues a ticket on load and unpaired operators are directed to local pairing', async ({ page }) => {
  const activationRequests: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/api/native-discovery/activation')) activationRequests.push(request.url()); });
  await page.goto('/native-discovery');
  await expect(page.getByRole('link', { name: 'pair this browser' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
  await expect.poll(() => activationRequests).toHaveLength(0);
  await expect(page.getByText(/cannot prove InDesign document state/)).toBeVisible();
});

test('one deliberate activation is transient, clipboard-controlled, recoverable and revocable', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openConsole(page);
  await expect(page.getByText('Enabled by server')).toBeVisible();
  await expect(page.getByText('Inspection unavailable · mutation disabled · proof unavailable')).toBeVisible();
  await page.getByLabel('Measured InDesign host.version').fill('21.6.0');
  await page.getByLabel("Measured raw require('uxp').versions.uxp").fill('uxp-9.3.0-local');
  await page.getByLabel(/I independently confirmed zero open InDesign documents/).check();
  await page.getByLabel(/I have fresh owner authorization for this exact one-ticket/).check();

  let activationCount = 0;
  await page.route('**/api/native-discovery/activation', async (route) => {
    activationCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.continue();
  });
  const activationRequest = page.waitForRequest((request) => request.url().endsWith('/api/native-discovery/activation'));
  const activationResponse = page.waitForResponse((response) => response.url().endsWith('/api/native-discovery/activation'));
  const button = page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' });
  await button.click();
  await button.dispatchEvent('click');
  const request = await activationRequest;
  const headers = await request.allHeaders();
  expect(headers.origin).toBe(new URL(page.url()).origin);
  const response = await activationResponse;
  expect(response.status()).toBe(201);
  // The activation route refuses unless the real browser supplied Sec-Fetch-Site: same-origin.
  expect(activationCount).toBe(1);
  expect(request.postDataJSON()).toEqual({ expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local', confirmZeroDocumentDiscovery: true });
  const { ticket } = await response.json();
  expect(ticket.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await expect(page.getByRole('heading', { name: 'Ephemeral ticket handoff' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(ticket.credential);
  expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, url: location.href }))).toMatchObject({ local: 0, session: 0 });
  expect(await page.evaluate(() => indexedDB.databases())).toEqual([]);

  await page.getByRole('button', { name: 'Copy ticket JSON to clipboard' }).click();
  const copyStatus = page.locator('section[aria-labelledby="ticket-heading"] [role="status"]');
  const copyError = page.locator('section[aria-labelledby="ticket-heading"] [role="alert"]');
  await expect.poll(async () => (await copyStatus.count()) + (await copyError.count())).toBe(1);
  const copyWasVerified = await copyStatus.isVisible();
  if (copyWasVerified) {
    const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as { credential: string };
    expect(copied.credential).toBe(ticket.credential);
  } else {
    await expect(copyError).toContainText('could not verify the Mac clipboard');
  }

  await page.getByRole('button', { name: 'Show ticket JSON for manual copy' }).click();
  const visibleTicket = page.getByLabel(/Ticket text \(click inside, press/);
  await expect(visibleTicket).toBeVisible();
  expect(JSON.parse(await visibleTicket.inputValue()).credential).toBe(ticket.credential);
  await visibleTicket.click();
  const selection = await visibleTicket.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    return { start: textarea.selectionStart, end: textarea.selectionEnd, length: textarea.value.length };
  });
  expect(selection).toEqual({ start: 0, end: selection.length, length: selection.length });
  await expect(page.getByText(/click inside, press ⌘A then ⌘C; in InDesign click the ticket box and press ⌘V/)).toBeVisible();

  await page.reload();
  await expect(page.getByText('Owner browser session established')).toBeVisible();
  await expect(page.getByText('active', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Revoke unused active ticket' }).click();
  await expect(page.getByText('revoked', { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('revoked');
  await expect(page.getByText(/Only accepted-untrusted means transport was observed/)).toBeVisible();

  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations, JSON.stringify(axe.violations, null, 2)).toEqual([]);
});

test('console reflows on narrow screens without clipping candidate identifiers', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openConsole(page);
  await expect(page.getByText(/com\.folioweave\.native-host-discovery-candidate/)).toBeVisible();
  const dimensions = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client);
});

test('failed session-list reconciliation keeps activation fail-closed', async ({ page }) => {
  await pair(page);
  let listCalls = 0;
  await page.route('**/api/native-discovery/sessions', async (route) => {
    listCalls += 1;
    if (listCalls === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
    else await route.continue();
  });
  await page.goto('/native-discovery');
  await expect(page.getByText('Owner browser session established')).toBeVisible();
  await page.getByLabel('Measured InDesign host.version').fill('21.6.0');
  await page.getByLabel("Measured raw require('uxp').versions.uxp").fill('uxp-9.3.0-local');
  await page.getByLabel(/I independently confirmed zero open InDesign documents/).check();
  await page.getByLabel(/I have fresh owner authorization for this exact one-ticket/).check();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
  await page.getByRole('button', { name: 'Refresh preflight and session state' }).click();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeEnabled();
});

test('lost post-activation session-list response blocks another ticket until explicit recovery', async ({ page }) => {
  await pair(page);
  let listCalls = 0;
  await page.route('**/api/native-discovery/sessions', async (route) => {
    listCalls += 1;
    if (listCalls === 2 || listCalls === 3) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
    else await route.continue();
  });
  await page.goto('/native-discovery');
  await expect(page.getByText('Owner browser session established')).toBeVisible();
  await page.getByLabel('Measured InDesign host.version').fill('21.6.0');
  await page.getByLabel("Measured raw require('uxp').versions.uxp").fill('uxp-9.3.0-local');
  await page.getByLabel(/I independently confirmed zero open InDesign documents/).check();
  await page.getByLabel(/I have fresh owner authorization for this exact one-ticket/).check();
  const activation = page.waitForResponse((response) => response.url().endsWith('/api/native-discovery/activation'));
  await page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' }).click();
  expect((await activation).status()).toBe(201);
  await expect(page.getByText(/Reconcile durable sessions; do not retry automatically/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
  await page.getByRole('button', { name: 'Refresh preflight and session state' }).click();
  await expect(page.getByText('active', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Revoke unused active ticket' }).click();
  await expect(page.getByText('revoked', { exact: true })).toBeVisible();
});

test('ticket expiry clears page state and moves focus to durable session reconciliation', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.clock.install();
  await openConsole(page);
  await page.getByLabel('Measured InDesign host.version').fill('21.6.0');
  await page.getByLabel("Measured raw require('uxp').versions.uxp").fill('uxp-9.3.0-local');
  await page.getByLabel(/I independently confirmed zero open InDesign documents/).check();
  await page.getByLabel(/I have fresh owner authorization for this exact one-ticket/).check();
  await page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' }).click();
  await expect(page.getByRole('heading', { name: 'Ephemeral ticket handoff' })).toBeVisible();
  const copyButton = page.getByRole('button', { name: 'Copy ticket JSON to clipboard' });
  await copyButton.click();
  await expect.poll(async () => (await page.locator('section[aria-labelledby="ticket-heading"] [role="status"]').count()) +
    (await page.locator('section[aria-labelledby="ticket-heading"] [role="alert"]').count())).toBe(1);
  await copyButton.focus();
  await page.clock.fastForward(61_000);
  await expect(page.getByRole('heading', { name: 'Ephemeral ticket handoff' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.id)).toBe('sessions-heading');
  await expect(page.getByRole('status')).toContainText('Ticket expired');
  await expect(page.getByRole('button', { name: 'Issue one Stage 0 discovery ticket' })).toBeDisabled();
});
