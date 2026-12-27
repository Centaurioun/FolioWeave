import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { isSafeLocalLoopbackRequest } from '../src/server/request-origin.ts';
import { LOCAL_API_TOKEN_COOKIE, LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { createAppServer } from '../server.ts';

const PAIRING_SECRET = 'loopback-guard-integration-pairing-secret-0123456789';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, port: address.port, host: `127.0.0.1:${address.port}`, baseUrl: `http://127.0.0.1:${address.port}` };
}

function httpCall(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sendRawHttp(port: number, rawRequest: string): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(raw);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, raw });
    });
    socket.on('error', reject);
  });
}

async function createTestFixture(
  t: test.TestContext,
  options: { nativeDiscoveryEndpointOrigin?: string; readOnly?: boolean } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-loopback-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = path.join(dir, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifactStore.load();

  const project = repository.createProject({
    name: 'Loopback Guard Test Project',
    publicationTitle: 'Synthetic Magazine',
  });
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const pdfBytes = buildSampleSourceProofPdfBuffer();
  const idmlIngested = await repository.ingestBuffer(project.projectId, 'layout.idml', idmlBytes, false);
  const docxIngested = await repository.ingestBuffer(project.projectId, 'article.docx', docxBytes, false);
  const pdfIngested = await repository.ingestBuffer(project.projectId, 'proof.pdf', pdfBytes, false);
  const sourceArtifact = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: idmlBytes,
    validationStatus: 'structural',
  });
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const article = snapshot.articles[0]!;
  const plan = snapshot.issuePlans[0]!;

  const appRepository = options.readOnly
    ? new ProjectRepository(path.join(dataRoot, 'projects-v1'), undefined, { accessMode: 'read-only' })
    : repository;
  if (options.readOnly) {
    await appRepository.ensureInitialized();
  }

  const app = await createAppServer({
    dataRoot,
    projectRepository: appRepository,
    artifactStore,
    pairingSecret: PAIRING_SECRET,
    nativeDiscoveryEnabled: true,
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.nativeDiscoveryEndpointOrigin ? { nativeDiscoveryEndpointOrigin: options.nativeDiscoveryEndpointOrigin } : {}),
    aiSuggestionProvider: async () => ({
      articleId: article.articleId,
      recommendedArchetypeId: snapshot.archetypes[0]?.archetypeId ?? 'arch-1',
      confidence: 0.9,
      rationale: 'Synthetic test suggestion',
      provider: 'gemini-minimized-test',
    }) as never,
  });
  const srv = await listen(app);
  t.after(() => new Promise<void>((resolve, reject) => srv.server.close((err) => (err ? reject(err) : resolve()))));

  const token = app.locals.localApiToken as string;
  const tokenHeader = { [LOCAL_API_TOKEN_HEADER]: token };
  return {
    app,
    token,
    tokenHeader,
    ...srv,
    project,
    idmlFile: idmlIngested.file,
    docxFile: docxIngested.file,
    pdfFile: pdfIngested.file,
    artifact: sourceArtifact,
    article,
    plan,
  };
}

test('DNS rebinding: GET read, download, and export routes reject non-loopback and localhost Host headers with 403', async (t) => {
  const f = await createTestFixture(t);
  const readRoutes = [
    '/api/projects',
    `/api/files/${f.idmlFile.fileId}/download`,
    `/api/artifacts/${f.artifact.artifactId}/download`,
    `/api/issue-plans/${f.plan.planId}/export`,
  ];

  for (const route of readRoutes) {
    const evilHost = await httpCall(f.port, 'GET', route, { Host: 'evil.example:3000' });
    assert.equal(evilHost.status, 403, `${route} must reject Host: evil.example:3000`);
    assert.equal(JSON.parse(evilHost.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

    const localhostHost = await httpCall(f.port, 'GET', route, { Host: `localhost:${f.port}` });
    assert.equal(localhostHost.status, 403, `${route} must reject Host: localhost:<port>`);

    const crossSiteFetch = await httpCall(f.port, 'GET', route, {
      Host: f.host,
      'Sec-Fetch-Site': 'cross-site',
    });
    assert.equal(crossSiteFetch.status, 403, `${route} must reject Sec-Fetch-Site: cross-site`);

    const validCliRead = await httpCall(f.port, 'GET', route, { Host: f.host, ...f.tokenHeader });
    const isDownloadOrExportRoute = route !== '/api/projects';
    if (isDownloadOrExportRoute) {
      assert.equal(validCliRead.status, 403, `${route} requires same-origin Origin or Sec-Fetch-Site: same-origin`);
      assert.equal(JSON.parse(validCliRead.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
    } else {
      assert.equal(validCliRead.status, 200, `${route} must allow origin-less local CLI request on ${f.host}`);
    }

    const validBrowserRead = await httpCall(f.port, 'GET', route, {
      Host: f.host,
      'Sec-Fetch-Site': 'same-origin',
      ...f.tokenHeader,
    });
    assert.equal(validBrowserRead.status, 200, `${route} must allow same-origin browser request on ${f.host}`);
  }
});

test('CSRF and header spoofing: POST /api/projects, /api/ai/consent, and /api/ai/suggest-article reject cross-site Referer and duplicate headers through Express', async (t) => {
  const f = await createTestFixture(t);

  // Issue a real AI consent grant first so /api/ai/suggest-article would otherwise be reachable.
  const validConsent = await httpCall(
    f.port,
    'POST',
    '/api/ai/consent',
    {
      Host: f.host,
      Origin: f.baseUrl,
      Referer: `${f.baseUrl}/workbench`,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      ...f.tokenHeader,
    },
    JSON.stringify({
      projectId: f.project.projectId,
      articleId: f.article.articleId,
      disclosureVersion: 'gemini-minimized-v1',
      confirmed: true,
    }),
  );
  assert.equal(validConsent.status, 201, validConsent.body);
  const { grant } = JSON.parse(validConsent.body) as { grant: string };

  const mutationCases = [
    {
      path: '/api/projects',
      body: JSON.stringify({ name: 'Cross-Site Attempt', publicationTitle: 'Blocked' }),
    },
    {
      path: '/api/ai/consent',
      body: JSON.stringify({
        projectId: f.project.projectId,
        articleId: f.article.articleId,
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    },
    {
      path: '/api/ai/suggest-article',
      body: JSON.stringify({
        projectId: f.project.projectId,
        articleId: f.article.articleId,
        grant,
      }),
    },
  ];

  for (const mutation of mutationCases) {
    // 1. Cross-site Referer must be rejected by global Express middleware with 403
    const crossSiteReferer = await httpCall(
      f.port,
      'POST',
      mutation.path,
      {
        Host: f.host,
        Referer: 'https://attacker.example/csrf.html',
        'Content-Type': 'application/json',
      },
      mutation.body,
    );
    assert.equal(crossSiteReferer.status, 403, `${mutation.path} must reject cross-site Referer`);
    assert.equal(JSON.parse(crossSiteReferer.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

    // 2. Duplicate Origin headers sent over raw HTTP must be rejected with 403
    const dupOriginRaw = [
      `POST ${mutation.path} HTTP/1.1`,
      `Host: ${f.host}`,
      `Origin: ${f.baseUrl}`,
      'Origin: https://attacker.example',
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(mutation.body)}`,
      'Connection: close',
      '',
      mutation.body,
    ].join('\r\n');
    const dupOriginRes = await sendRawHttp(f.port, dupOriginRaw);
    assert.equal(dupOriginRes.status, 403, `${mutation.path} must reject duplicate Origin headers with 403`);

    // 3. Duplicate Referer headers sent over raw HTTP must be rejected with 403 via rawHeaders check
    const dupRefererRaw = [
      `POST ${mutation.path} HTTP/1.1`,
      `Host: ${f.host}`,
      `Referer: ${f.baseUrl}/workbench`,
      'Referer: https://attacker.example/csrf.html',
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(mutation.body)}`,
      'Connection: close',
      '',
      mutation.body,
    ].join('\r\n');
    const dupRefererRes = await sendRawHttp(f.port, dupRefererRaw);
    assert.equal(dupRefererRes.status, 403, `${mutation.path} must reject duplicate Referer headers with 403`);

    // 4. Comma-spoofed Host header through Express must be rejected with 403
    const spoofedHost = await httpCall(
      f.port,
      'POST',
      mutation.path,
      {
        Host: `${f.host}, evil.example:3000`,
        Origin: f.baseUrl,
        'Content-Type': 'application/json',
      },
      mutation.body,
    );
    assert.equal(spoofedHost.status, 403, `${mutation.path} must reject comma-spoofed Host header with 403`);
  }

  // Also verify duplicate Host rawHeaders directly in the unified guard
  assert.equal(
    isSafeLocalLoopbackRequest({
      method: 'POST',
      headers: { host: f.host, origin: f.baseUrl },
      rawHeaders: ['Host', f.host, 'Host', 'evil.example:3000', 'Origin', f.baseUrl],
    }),
    false,
  );

  // Positive check: valid same-origin request to /api/ai/suggest-article still succeeds using the unconsumed grant
  const validSuggest = await httpCall(
    f.port,
    'POST',
    '/api/ai/suggest-article',
    {
      Host: f.host,
      Origin: f.baseUrl,
      Referer: `${f.baseUrl}/workbench`,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      ...f.tokenHeader,
    },
    JSON.stringify({
      projectId: f.project.projectId,
      articleId: f.article.articleId,
      grant,
    }),
  );
  assert.equal(validSuggest.status, 200, validSuggest.body);
});

test('custom port: createAppServer bound to http://127.0.0.1:4123 accepts 127.0.0.1:4123 and rejects 127.0.0.1:3000 on status and discovery routes', async (t) => {
  const f = await createTestFixture(t, { nativeDiscoveryEndpointOrigin: 'http://127.0.0.1:4123' });

  for (const route of ['/api/local-identity/status', '/api/native-discovery/operator-status']) {
    const allowed = await httpCall(f.port, 'GET', route, {
      Host: '127.0.0.1:4123',
      'Sec-Fetch-Site': 'same-origin',
      ...f.tokenHeader,
    });
    assert.equal(allowed.status, 200, `${route} must accept configured custom port 127.0.0.1:4123`);

    const wrongPort = await httpCall(f.port, 'GET', route, {
      Host: '127.0.0.1:3000',
      'Sec-Fetch-Site': 'same-origin',
      ...f.tokenHeader,
    });
    assert.equal(wrongPort.status, 403, `${route} must reject default port 127.0.0.1:3000 when configured for 4123`);

    const missingFetchSite = await httpCall(f.port, 'GET', route, {
      Host: '127.0.0.1:4123',
      ...f.tokenHeader,
    });
    assert.equal(missingFetchSite.status, 403, `${route} must still require Sec-Fetch-Site: same-origin`);
  }

  const operatorBody = JSON.parse(
    (
      await httpCall(f.port, 'GET', '/api/native-discovery/operator-status', {
        Host: '127.0.0.1:4123',
        'Sec-Fetch-Site': 'same-origin',
        ...f.tokenHeader,
      })
    ).body,
  ) as { endpoint: string };
  assert.equal(operatorBody.endpoint, 'http://127.0.0.1:4123/api/native-discovery/report');
});

test('inline downloads include X-Content-Type-Options: nosniff and Content-Security-Policy: default-src \'none\'; sandbox', async (t) => {
  const f = await createTestFixture(t);

  const inlineRes = await httpCall(f.port, 'GET', `/api/files/${f.pdfFile.fileId}/download?inline=1`, {
    Host: f.host,
    'Sec-Fetch-Site': 'same-origin',
    ...f.tokenHeader,
  });
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(inlineRes.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.match(String(inlineRes.headers['content-disposition']), /^inline;/);

  const attachmentRes = await httpCall(f.port, 'GET', `/api/files/${f.idmlFile.fileId}/download`, {
    Host: f.host,
    'Sec-Fetch-Site': 'same-origin',
    ...f.tokenHeader,
  });
  assert.equal(attachmentRes.status, 200);
  assert.equal(attachmentRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(attachmentRes.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.match(String(attachmentRes.headers['content-disposition']), /^attachment;/);
});

test('pairing and execution-authority routes reject localhost/origin-less requests and accept canonical 127.0.0.1:<port> same-origin browser requests', async (t) => {
  const f = await createTestFixture(t);

  // Origin-less CLI POST to /api/projects succeeds
  const cliProject = await httpCall(
    f.port,
    'POST',
    '/api/projects',
    { Host: f.host, 'Content-Type': 'application/json', ...f.tokenHeader },
    JSON.stringify({ name: 'CLI Project', publicationTitle: 'CLI Pub' }),
  );
  assert.equal(cliProject.status, 201);

  // Origin-less POST to /api/local-identity/pair is rejected with 403
  const originlessPair = await httpCall(
    f.port,
    'POST',
    '/api/local-identity/pair',
    { Host: f.host, 'Content-Type': 'application/json', ...f.tokenHeader },
    JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  );
  assert.equal(originlessPair.status, 403);

  // localhost Origin/Host on /api/local-identity/pair is rejected with 403 (canonical 127.0.0.1 only)
  const localhostPair = await httpCall(
    f.port,
    'POST',
    '/api/local-identity/pair',
    {
      Host: `localhost:${f.port}`,
      Origin: `http://localhost:${f.port}`,
      'Content-Type': 'application/json',
      ...f.tokenHeader,
    },
    JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  );
  assert.equal(localhostPair.status, 403);

  // Canonical same-origin pairing succeeds
  const validPair = await httpCall(
    f.port,
    'POST',
    '/api/local-identity/pair',
    {
      Host: f.host,
      Origin: f.baseUrl,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      ...f.tokenHeader,
    },
    JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  );
  assert.equal(validPair.status, 200);
});

test('cookie-authenticated download and export routes enforce source-download policy in standard and readOnly modes', async (t) => {
  for (const readOnly of [false, true]) {
    const f = await createTestFixture(t, { readOnly });
    const cookieHeader = { Cookie: `${LOCAL_API_TOKEN_COOKIE}=${f.token}` };
    const downloadRoutes = [
      `/api/files/${f.idmlFile.fileId}/download`,
      `/api/artifacts/${f.artifact.artifactId}/download`,
      `/api/issue-plans/${f.plan.planId}/export`,
      `/API/ARTIFACTS/${f.artifact.artifactId}/DOWNLOAD`,
      `/API/ISSUE-PLANS/${f.plan.planId}/EXPORT`,
    ];

    for (const route of downloadRoutes) {
      const fetchSiteNone = await httpCall(f.port, 'GET', route, {
        Host: f.host,
        'Sec-Fetch-Site': 'none',
        ...cookieHeader,
      });
      assert.equal(fetchSiteNone.status, 403, `${route} (readOnly=${readOnly}) must reject Sec-Fetch-Site: none`);
      assert.equal(JSON.parse(fetchSiteNone.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

      const crossSite = await httpCall(f.port, 'GET', route, {
        Host: f.host,
        'Sec-Fetch-Site': 'cross-site',
        ...cookieHeader,
      });
      assert.equal(crossSite.status, 403, `${route} (readOnly=${readOnly}) must reject Sec-Fetch-Site: cross-site`);
      assert.equal(JSON.parse(crossSite.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

      const headerless = await httpCall(f.port, 'GET', route, {
        Host: f.host,
        ...cookieHeader,
      });
      assert.equal(headerless.status, 403, `${route} (readOnly=${readOnly}) must reject headerless cookie request`);
      assert.equal(JSON.parse(headerless.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

      const foreignReferer = await httpCall(f.port, 'GET', route, {
        Host: f.host,
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'https://attacker.example/leak',
        ...cookieHeader,
      });
      assert.equal(foreignReferer.status, 403, `${route} (readOnly=${readOnly}) must reject foreign Referer`);
      assert.equal(JSON.parse(foreignReferer.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

      const unauthenticatedHeaderless = await httpCall(f.port, 'GET', route, {
        Host: f.host,
      });
      assert.equal(unauthenticatedHeaderless.status, 403, `${route} (readOnly=${readOnly}) must reject before token check`);
      assert.equal(JSON.parse(unauthenticatedHeaderless.body).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

      const sameOrigin = await httpCall(f.port, 'GET', route, {
        Host: f.host,
        'Sec-Fetch-Site': 'same-origin',
        ...cookieHeader,
      });
      // readOnly route allowlist uses case-sensitive lowercase regexes; lowercase routes must return 200 in both modes
      if (!readOnly || route === route.toLowerCase()) {
        assert.equal(sameOrigin.status, 200, `${route} (readOnly=${readOnly}) must allow Sec-Fetch-Site: same-origin with cookie`);
        assert.equal(sameOrigin.headers['x-content-type-options'], 'nosniff');
        assert.equal(sameOrigin.headers['content-security-policy'], "default-src 'none'; sandbox");
        assert.match(String(sameOrigin.headers['content-disposition']), /^attachment;/);
      }
    }
  }
});
