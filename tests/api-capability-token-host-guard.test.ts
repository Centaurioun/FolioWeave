import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { attachSpaFrontend, createAppServer } from '../server.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LOCAL_API_TOKEN_HEADER, LOCAL_API_TOKEN_META_NAME } from '../src/server/local-api-token.ts';
import { buildSampleSourceProofPdfBuffer, buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { activateSyntheticPilot, PILOT_ACTIVATION_CONFIRMATION } from '../tools/native-inspector/activate-synthetic-pilot.ts';
import { prepareSyntheticPilot } from '../tools/native-inspector/prepare-synthetic-pilot.ts';
import { postCoordinatorRequest } from '../tools/native-inspector/execution-coordinator-client.ts';

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function sendRawHttp(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string | string[]>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const bodyText = options.body;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: options.path,
        method: options.method,
        headers: {
          ...(bodyText !== undefined ? { 'Content-Length': String(Buffer.byteLength(bodyText)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

/** Sends a raw HTTP/1.1 request over TCP to test duplicate headers that Node's http.request would normalize. */
function sendRawTcpHttp(port: number, rawPayload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawPayload);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const [head = '', body = ''] = text.split('\r\n\r\n');
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, body });
    });
  });
}

async function allocateEphemeralPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function startFixture(t: test.TestContext, options: {
  port?: number;
  pairingSecret?: string;
  nativeDiscoveryEnabled?: boolean;
  withStaticSpa?: boolean;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-api-cap-token-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await Promise.all([artifacts.load(), jobs.load()]);

  const port = options.port ?? await allocateEphemeralPort();
  const app = await createAppServer({
    projectRepository: repository,
    artifactStore: artifacts,
    jobStore: jobs,
    dataRoot,
    port,
    pairingSecret: options.pairingSecret ?? 'capability-token-test-pairing-secret-0123456789',
    nativeDiscoveryEnabled: options.nativeDiscoveryEnabled ?? true,
    aiSuggestionProvider: async () => ({
      articleId: 'stub',
      suggestedArchetypeId: 'stub',
      confidence: 0.5,
      reasoning: 'stub',
    } as never),
  });

  if (options.withStaticSpa) {
    const distDir = path.join(root, 'dist');
    await mkdtemp(path.join(root, 'dist-unused-'));
    await import('node:fs/promises').then((fs) => fs.mkdir(distDir, { recursive: true }));
    await writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><head><title>FolioWeave Test</title></head><body><div id="root"></div></body></html>',
      'utf8',
    );
    await attachSpaFrontend(app, { mode: 'static', distPath: distDir });
  }

  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const token = app.locals.localApiToken as string;
  assert.ok(typeof token === 'string' && token.length >= 32);
  return { root, repository, artifacts, jobs, app, server, port, host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, token, dataRoot };
}

test('synthetic pilot preparation and activation read the active token and complete through real guarded middleware', async (t) => {
  const f = await startFixture(t, { port: 3000, pairingSecret: 'capability-token-test-pairing-secret-0123456789' });
  await writeFile(path.join(f.dataRoot, 'local-api-token'), `${f.token}\n`, { mode: 0o600, flag: 'wx' });
  const outputDir = path.join(f.root, '.local', 'artifacts', 'g1-live-pilot', 'run-one');

  const result = await prepareSyntheticPilot({
    baseUrl: 'http://127.0.0.1:3000',
    pairingSecret: 'capability-token-test-pairing-secret-0123456789',
    outputDir,
    workspaceRoot: f.root,
    dataRoot: f.dataRoot,
  });

  assert.equal(result.classification, 'synthetic-structural-idml-not-native-validated');
  assert.match(result.readinessJobId, /^[A-Za-z0-9._:-]+$/);
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as Record<string, any>;
  assert.equal(manifest.readinessJobId, result.readinessJobId);
  assert.equal(manifest.worker?.hostContacted, false);
  const ticketPath = path.join(f.root, '.local', 'artifacts', 'g1-live-pilot', 'run-one', 'ticket.json');
  const activation = await activateSyntheticPilot({
    baseUrl: 'http://127.0.0.1:3000',
    evidencePath: result.manifestPath,
    ticketPath,
    expectedHostVersion: '21.6.0.57',
    expectedUxpVersion: '8.0.0',
    confirmation: PILOT_ACTIVATION_CONFIRMATION,
    pairingSecret: 'capability-token-test-pairing-secret-0123456789',
    workspaceRoot: f.root,
    dataRoot: f.dataRoot,
  });
  assert.equal(activation.jobId, result.readinessJobId);
  assert.equal(activation.classification, 'owner-issued-one-use-channel-ticket');
  assert.equal(JSON.stringify(activation).includes(f.token), false);
  assert.equal(JSON.stringify(result).includes(f.token), false);
  assert.equal(JSON.stringify(manifest).includes(f.token), false);
});

test('coordinator transport reads the active token and passes the real guarded authenticated route', async (t) => {
  const secret = 'coordinator-token-test-pairing-secret-0123456789';
  const f = await startFixture(t, { pairingSecret: secret });
  await writeFile(path.join(f.dataRoot, 'local-api-token'), `${f.token}\n`, { mode: 0o600, flag: 'wx' });
  const pairing = await fetch(`${f.origin}/api/local-identity/pair`, {
    method: 'POST',
    headers: { Origin: f.origin, 'Content-Type': 'application/json', [LOCAL_API_TOKEN_HEADER]: f.token },
    body: JSON.stringify({ pairingSecret: secret }),
  });
  assert.equal(pairing.status, 200);
  const cookie = pairing.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie?.startsWith('folio_local_session='));

  await assert.rejects(
    () => postCoordinatorRequest(f.origin, 'status', cookie!, { runId: 'synthetic-run' }, f.dataRoot),
    /HTTP 503/,
    'a 503 from the unprovisioned authority handler proves token and paired-session checks passed',
  );
});

test('per-boot capability token is required on GET and POST API routes including AI consent and suggestion', async (t) => {
  const f = await startFixture(t);
  const project = f.repository.createProject({ name: 'Token Test', publicationTitle: 'Security Issue' });
  const ingested = await f.repository.ingestBuffer(project.projectId, 'story.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const articleId = ingested.article!.articleId;

  const wrongToken = 'wrong-token-value-that-has-plenty-of-length-123456';
  const staleToken = 'b'.repeat(64);
  assert.notEqual(staleToken, f.token);
  const cases: Array<{ method: string; path: string; body?: string }> = [
    { method: 'GET', path: '/api/projects' },
    { method: 'POST', path: '/api/projects', body: JSON.stringify({ name: 'No Token', publicationTitle: 'Pub' }) },
    { method: 'POST', path: '/api/ai/consent', body: JSON.stringify({ projectId: project.projectId, articleId, disclosureVersion: 'gemini-minimized-v1', confirmed: true }) },
    { method: 'POST', path: '/api/ai/suggest-article', body: JSON.stringify({ projectId: project.projectId, articleId, grant: 'fake-grant' }) },
  ];

  for (const item of cases) {
    const baseHeaders: Record<string, string> = {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      ...(item.body ? { 'Content-Type': 'application/json' } : {}),
    };
    const missing = await sendRawHttp(f.port, { ...item, headers: baseHeaders });
    assert.equal(missing.status, 403, `${item.method} ${item.path} without token must be 403`);
    assert.equal(JSON.parse(missing.body).error, 'LOCAL_API_TOKEN_REQUIRED');

    const wrong = await sendRawHttp(f.port, {
      ...item,
      headers: { ...baseHeaders, [LOCAL_API_TOKEN_HEADER]: wrongToken },
    });
    assert.equal(wrong.status, 403, `${item.method} ${item.path} with wrong token must be 403`);
    assert.equal(JSON.parse(wrong.body).error, 'LOCAL_API_TOKEN_REQUIRED');

    const stale = await sendRawHttp(f.port, {
      ...item,
      headers: { ...baseHeaders, [LOCAL_API_TOKEN_HEADER]: staleToken },
    });
    assert.equal(stale.status, 403, `${item.method} ${item.path} with a stale-shaped token must be 403`);
    assert.equal(JSON.parse(stale.body).error, 'LOCAL_API_TOKEN_REQUIRED');
  }

  // Positive verification with valid token
  const getProjects = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/projects',
    headers: { Host: f.host, [LOCAL_API_TOKEN_HEADER]: f.token },
  });
  assert.equal(getProjects.status, 200);

  const consent = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/ai/consent',
    headers: {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
    body: JSON.stringify({ projectId: project.projectId, articleId, disclosureVersion: 'gemini-minimized-v1', confirmed: true }),
  });
  assert.equal(consent.status, 201, consent.body);
});

test('API capability guard matches canonical routes and rejects non-canonical /API prefixes at the edge', async (t) => {
  const f = await startFixture(t);
  const canonicalRouteCases = ['/api/projects', '/api/PROJECTS/', '/api/projects?view=synthetic'];
  const nonCanonicalPrefixCases = ['/API', '/API/projects', '/Api/Projects', '/aPi/projects', '/API/PROJECTS/', '/API/projects?view=synthetic'];

  const headerVariants: Array<Record<string, string>> = [
    { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
    { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin', [LOCAL_API_TOKEN_HEADER]: f.token },
  ];
  for (const routePath of nonCanonicalPrefixCases) {
    for (const headers of headerVariants) {
      const res = await sendRawHttp(f.port, { method: 'GET', path: routePath, headers });
      assert.equal(res.status, 400, `${routePath} non-canonical /api prefix must be rejected at the edge`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(JSON.parse(res.body).error, 'API_PATH_CASE_INVALID');
    }
  }

  for (const routePath of canonicalRouteCases) {
    const missing = await sendRawHttp(f.port, {
      method: 'GET', path: routePath,
      headers: { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(missing.status, 403, `${routePath} without token must be rejected before route dispatch`);
    assert.equal(JSON.parse(missing.body).error, 'LOCAL_API_TOKEN_REQUIRED');

    const authorized = await sendRawHttp(f.port, {
      method: 'GET', path: routePath,
      headers: { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin', [LOCAL_API_TOKEN_HEADER]: f.token },
    });
    assert.equal(authorized.status, 200, `${routePath} with token must retain Express route behavior`);

    const wrongHost = await sendRawHttp(f.port, {
      method: 'GET', path: routePath,
      headers: { Host: 'attacker.example:3000', Origin: f.origin, [LOCAL_API_TOKEN_HEADER]: f.token },
    });
    assert.equal(wrongHost.status, 403, `${routePath} must retain Host validation`);

    const crossOrigin = await sendRawHttp(f.port, {
      method: 'GET', path: routePath,
      headers: { Host: f.host, Origin: 'https://attacker.example', [LOCAL_API_TOKEN_HEADER]: f.token },
    });
    assert.equal(crossOrigin.status, 403, `${routePath} must retain Origin validation`);
  }

  const projectCount = f.repository.listProjects().length;
  for (const routePath of [...canonicalRouteCases, ...nonCanonicalPrefixCases]) {
    const denied = await sendRawHttp(f.port, {
      method: 'POST', path: routePath,
      headers: { Host: f.host, Origin: f.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Synthetic unauthorized route test', publicationTitle: 'Synthetic' }),
    });
    const expectedStatus = routePath.startsWith('/api') ? 403 : 400;
    assert.equal(denied.status, expectedStatus, `${routePath} mutation without token must be denied`);
  }
  assert.equal(f.repository.listProjects().length, projectCount, 'denied route variants must not create a project');

  const callback = await sendRawHttp(f.port, {
    method: 'POST', path: '/api/NATIVE-CHANNEL/REPORT',
    headers: { Host: f.host, Origin: f.origin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(callback.status, 409, 'canonical /api bearer callback route must reach its own credential gate');
  assert.equal(JSON.parse(callback.body).error, 'NATIVE_CHANNEL_REPORT_REFUSED');

  const discoveryPreflight = await sendRawHttp(f.port, {
    method: 'OPTIONS', path: '/api/NATIVE-DISCOVERY/REPORT',
    headers: { Host: f.host, Origin: f.origin },
  });
  assert.equal(discoveryPreflight.status, 405, 'canonical /api discovery OPTIONS exception must reach its own refusal handler');
  assert.equal(JSON.parse(discoveryPreflight.body).error, 'NATIVE_DISCOVERY_PREFLIGHT_NOT_SUPPORTED');

  const nonExceptionMethod = await sendRawHttp(f.port, {
    method: 'GET', path: '/api/NATIVE-CHANNEL/REPORT',
    headers: { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(nonExceptionMethod.status, 403, 'methods outside the bearer callback exception still require the API token');
  assert.equal(JSON.parse(nonExceptionMethod.body).error, 'LOCAL_API_TOKEN_REQUIRED');

  const discoveryNonExceptionMethod = await sendRawHttp(f.port, {
    method: 'GET', path: '/api/NATIVE-DISCOVERY/REPORT',
    headers: { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(discoveryNonExceptionMethod.status, 403, 'discovery methods outside POST/OPTIONS still require the API token');
  assert.equal(JSON.parse(discoveryNonExceptionMethod.body).error, 'LOCAL_API_TOKEN_REQUIRED');

  for (const [method, badPath] of [
    ['POST', '/API/native-channel/report'],
    ['OPTIONS', '/API/NATIVE-DISCOVERY/REPORT'],
    ['GET', '/API/native-channel/report'],
    ['GET', '/API/NATIVE-DISCOVERY/REPORT'],
  ] as const) {
    const res = await sendRawHttp(f.port, {
      method,
      path: badPath,
      headers: { Host: f.host, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(res.status, 400, `${method} ${badPath} non-canonical prefix must return 400`);
    assert.equal(JSON.parse(res.body).error, 'API_PATH_CASE_INVALID');
  }
});

test('host, cross-site Referer, cross-site Origin, and duplicate headers are rejected with 403 even with a valid token', async (t) => {
  const f = await startFixture(t);

  // Mismatched Host on GET (DNS rebinding & wrong port & localhost alias)
  for (const badHost of ['attacker.example:3000', `localhost:${f.port}`, `127.0.0.1:${f.port === 3000 ? 3001 : 3000}`]) {
    const res = await sendRawHttp(f.port, {
      method: 'GET',
      path: '/api/projects',
      headers: { Host: badHost, [LOCAL_API_TOKEN_HEADER]: f.token },
    });
    assert.equal(res.status, 403, `GET /api/projects with Host=${badHost} must be 403`);
    assert.equal(JSON.parse(res.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
  }

  // Cross-site Referer on POST /api/ai/consent and GET /api/projects
  for (const reqSpec of [
    { method: 'GET', path: '/api/projects' },
    { method: 'POST', path: '/api/ai/consent', body: JSON.stringify({ confirmed: true, disclosureVersion: 'gemini-minimized-v1' }) },
  ]) {
    const res = await sendRawHttp(f.port, {
      ...reqSpec,
      headers: {
        Host: f.host,
        Referer: 'https://attacker.example/csrf.html',
        ...(reqSpec.body ? { 'Content-Type': 'application/json' } : {}),
        [LOCAL_API_TOKEN_HEADER]: f.token,
      },
    });
    assert.equal(res.status, 403, `${reqSpec.method} ${reqSpec.path} with cross-site Referer must be 403`);
    assert.equal(JSON.parse(res.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
  }

  // Duplicate Origin header over raw TCP even with valid token
  const dupOriginBody = JSON.stringify({ name: 'Dup Origin', publicationTitle: 'Pub' });
  const dupOrigin = await sendRawTcpHttp(
    f.port,
    [
      'POST /api/projects HTTP/1.1',
      `Host: ${f.host}`,
      `Origin: ${f.origin}`,
      'Origin: https://attacker.example',
      `X-FolioWeave-Local-Token: ${f.token}`,
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(dupOriginBody)}`,
      'Connection: close',
      '',
      dupOriginBody,
    ].join('\r\n'),
  );
  assert.equal(dupOrigin.status, 403, `Duplicate Origin header must be 403, got ${dupOrigin.status}`);

  // Duplicate capability token header over raw TCP
  const dupToken = await sendRawTcpHttp(
    f.port,
    [
      'GET /api/projects HTTP/1.1',
      `Host: ${f.host}`,
      `X-FolioWeave-Local-Token: ${f.token}`,
      `X-FolioWeave-Local-Token: ${f.token}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  );
  assert.equal(dupToken.status, 403, `Duplicate token header must be 403, got ${dupToken.status}`);
});

test('SPA HTML entrypoint injects the per-boot token and enables authenticated API reads and mutations', async (t) => {
  const f = await startFixture(t, { withStaticSpa: true });

  // Non-loopback host on SPA HTML is rejected and never leaks the token
  const badHtml = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/',
    headers: { Host: 'attacker.example:3000' },
  });
  assert.equal(badHtml.status, 403);
  assert.equal(badHtml.body.includes(f.token), false);

  // Valid loopback host receives SPA HTML with injected meta token and strict cookie
  const htmlRes = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/',
    headers: { Host: f.host },
  });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers['cache-control'], 'no-store');
  const setCookie = htmlRes.headers['set-cookie']?.[0] ?? '';
  assert.match(setCookie, /folio_local_api_token=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);

  const metaMatch = new RegExp(`<meta\\s+name="${LOCAL_API_TOKEN_META_NAME}"\\s+content="([^"]+)"\\s*\\/?>`).exec(htmlRes.body);
  assert.ok(metaMatch?.[1], 'SPA HTML must contain injected capability token meta tag');
  const extractedToken = metaMatch[1]!;
  assert.equal(extractedToken, f.token);

  // Use extracted token for GET and POST /api/projects
  const listRes = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/projects',
    headers: { Host: f.host, [LOCAL_API_TOKEN_HEADER]: extractedToken },
  });
  assert.equal(listRes.status, 200);

  const createRes = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/projects',
    headers: {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: extractedToken,
    },
    body: JSON.stringify({ name: 'SPA Boot Project', publicationTitle: 'SPA Issue' }),
  });
  assert.equal(createRes.status, 201, createRes.body);

  // Cookie alone (without X-FolioWeave-Local-Token header) must still be rejected on JSON API routes
  const cookiePair = setCookie.split(';')[0]!;
  const cookieOnlyProjects = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/projects',
    headers: { Host: f.host, Cookie: cookiePair },
  });
  assert.equal(cookieOnlyProjects.status, 403);
});

test('non-default PORT works for local-identity/status and native-discovery/operator-status, and /api/native-channel/report remains bearer-authenticated', async (t) => {
  const customPort = await allocateEphemeralPort();
  assert.notEqual(customPort, 3000);
  const f = await startFixture(t, { port: customPort, nativeDiscoveryEnabled: true });

  // Both status routes succeed on the non-default port
  const identityStatus = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/local-identity/status',
    headers: {
      Host: f.host,
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
  });
  assert.equal(identityStatus.status, 200, identityStatus.body);

  const discoveryStatus = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/native-discovery/operator-status',
    headers: {
      Host: f.host,
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
  });
  assert.equal(discoveryStatus.status, 200, discoveryStatus.body);
  const discoveryJson = JSON.parse(discoveryStatus.body) as { endpoint: string };
  assert.equal(discoveryJson.endpoint, `${f.origin}/api/native-discovery/report`);

  // Hardcoded port 3000 host is rejected when bound to customPort
  const wrongPortStatus = await sendRawHttp(f.port, {
    method: 'GET',
    path: '/api/local-identity/status',
    headers: {
      Host: '127.0.0.1:3000',
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
  });
  assert.equal(wrongPortStatus.status, 403);

  // /api/native-channel/report remains exempt from browser capability token while enforcing loopback Host
  const project = f.repository.createProject({ name: 'Channel Exempt', publicationTitle: 'Pub' });
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const ingested = await f.repository.ingestBuffer(project.projectId, 'layout.idml', idmlBytes, false);
  const source = await f.artifacts.putSource({ projectId: project.projectId, bytes: idmlBytes, validationStatus: 'structural' });
  const plan = f.repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;

  const pair = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/local-identity/pair',
    headers: {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
    body: JSON.stringify({ pairingSecret: 'capability-token-test-pairing-secret-0123456789' }),
  });
  assert.equal(pair.status, 200, pair.body);
  const sessionCookie = pair.headers['set-cookie']![0]!.split(';')[0]!;

  const readiness = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/native-readiness',
    headers: {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: sessionCookie,
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
    body: JSON.stringify({
      projectId: project.projectId,
      fileId: ingested.file.fileId,
      sourceArtifactId: source.artifactId,
      issuePlanId: plan.planId,
      expectedIssuePlanVersion: plan.version,
      idempotencyKey: 'exempt-channel-readiness',
    }),
  });
  assert.equal(readiness.status, 201, readiness.body);
  const jobId = (JSON.parse(readiness.body) as { job: { jobId: string } }).job.jobId;

  const activation = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/native-channel/pilot-activation',
    headers: {
      Host: f.host,
      Origin: f.origin,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: sessionCookie,
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: f.token,
    },
    body: JSON.stringify({ jobId, expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmReadOnly: true }),
  });
  assert.equal(activation.status, 201, activation.body);
  const ticket = (JSON.parse(activation.body) as { ticket: Record<string, any> }).ticket;

  const reportPayload = JSON.stringify({
    classification: 'authenticated-transport-session-report-untrusted',
    protocolVersion: ticket.protocolVersion,
    sessionId: ticket.sessionId,
    requestId: ticket.requestId,
    nonce: ticket.nonce,
    targetScopeDigest: ticket.targetScopeDigest,
    activationScopeDigest: ticket.activationScopeDigest,
    pluginSha256: ticket.pluginSha256,
    capabilities: ticket.capabilities,
    target: ticket.target,
    capturedAt: new Date().toISOString(),
    host: { name: 'InDesign', version: '21.0.0', uxpVersion: '8.0.0' },
    documentCount: 1,
    docs: [{ id: 'doc-1', fullName: ticket.target.expectedPath, filePath: ticket.target.expectedPath, saved: true, modified: false }],
  });

  // Bad Host on /api/native-channel/report is still rejected with 403
  const badHostReport = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/native-channel/report',
    headers: {
      Host: 'attacker.example:3000',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ticket.credential}`,
    },
    body: reportPayload,
  });
  assert.equal(badHostReport.status, 403);

  // Valid loopback Host + Bearer token WITHOUT X-FolioWeave-Local-Token succeeds
  const validReport = await sendRawHttp(f.port, {
    method: 'POST',
    path: '/api/native-channel/report',
    headers: {
      Host: f.host,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ticket.credential}`,
    },
    body: reportPayload,
  });
  assert.equal(validReport.status, 200, validReport.body);
});

test('inline file downloads set X-Content-Type-Options: nosniff and Content-Security-Policy: sandbox', async (t) => {
  const f = await startFixture(t, { withStaticSpa: true });
  const project = f.repository.createProject({ name: 'Download Headers', publicationTitle: 'Pub' });
  const pdfBuffer = buildSampleSourceProofPdfBuffer();
  const ingested = await f.repository.ingestBuffer(project.projectId, 'proof.pdf', pdfBuffer, false);
  const downloadPath = `/api/files/${encodeURIComponent(ingested.file.fileId)}/download?inline=1`;

  // Unauthenticated download is rejected
  const unauth = await sendRawHttp(f.port, {
    method: 'GET',
    path: downloadPath,
    headers: { Host: f.host },
  });
  assert.equal(unauth.status, 403);

  // Authenticated via capability token header
  const inlineRes = await sendRawHttp(f.port, {
    method: 'GET',
    path: downloadPath,
    headers: { Host: f.host, 'Sec-Fetch-Site': 'same-origin', [LOCAL_API_TOKEN_HEADER]: f.token },
  });
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(inlineRes.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.match(String(inlineRes.headers['content-disposition']), /^inline;/);

  // Authenticated via SPA-issued SameSite=Strict boot token cookie (for <object> and <a href>)
  const htmlRes = await sendRawHttp(f.port, { method: 'GET', path: '/', headers: { Host: f.host } });
  const cookiePair = htmlRes.headers['set-cookie']![0]!.split(';')[0]!;
  const cookieInlineRes = await sendRawHttp(f.port, {
    method: 'GET',
    path: downloadPath,
    headers: { Host: f.host, 'Sec-Fetch-Site': 'same-origin', Cookie: cookiePair },
  });
  assert.equal(cookieInlineRes.status, 200);
  assert.equal(cookieInlineRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(cookieInlineRes.headers['content-security-policy'], "default-src 'none'; sandbox");

  const mixedCaseSubpath = `/api/FILES/${encodeURIComponent(ingested.file.fileId)}/DOWNLOAD?inline=1`;
  const mixedCaseWithoutCookie = await sendRawHttp(f.port, {
    method: 'GET', path: mixedCaseSubpath,
    headers: { Host: f.host, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(mixedCaseWithoutCookie.status, 403, 'mixed-case download sub-path must still require its download capability');
  const mixedCaseWithCookie = await sendRawHttp(f.port, {
    method: 'GET', path: mixedCaseSubpath,
    headers: { Host: f.host, 'Sec-Fetch-Site': 'same-origin', Cookie: cookiePair },
  });
  assert.equal(mixedCaseWithCookie.status, 200, 'canonical /api mixed-case sub-path must preserve the existing browser-download cookie contract');
  assert.equal(mixedCaseWithCookie.headers['content-type'], 'application/pdf');
  assert.equal(mixedCaseWithCookie.headers['x-content-type-options'], 'nosniff');
  assert.equal(mixedCaseWithCookie.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.match(mixedCaseWithCookie.body, /^%PDF-/);

  const nonCanonicalDownloadPath = `/API/FILES/${encodeURIComponent(ingested.file.fileId)}/DOWNLOAD?inline=1`;
  const nonCanonicalDownload = await sendRawHttp(f.port, {
    method: 'GET', path: nonCanonicalDownloadPath,
    headers: { Host: f.host, 'Sec-Fetch-Site': 'same-origin', Cookie: cookiePair },
  });
  assert.equal(nonCanonicalDownload.status, 400, 'non-canonical /API prefix download route must be rejected at the edge');
  assert.equal(JSON.parse(nonCanonicalDownload.body).error, 'API_PATH_CASE_INVALID');
});
