#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyBridgeAuthenticationPatch, BRIDGE_AUTH_MARKER } from './bridge-auth-patch.mjs';
import { extractUpstreamReadOnlyScript } from './native-script-policy.mjs';
import { UPSTREAM_BRIDGE_BUILD_SHA256, UPSTREAM_BRIDGE_PATCHED_SHA256, UPSTREAM_COMMIT, UPSTREAM_ENTRY_SHA256, UPSTREAM_FONT_LIST_HANDLER_SHA256, UPSTREAM_FONT_LIST_WRAPPED_SHA256, UPSTREAM_LIST_OPEN_COMPONENTS, UPSTREAM_LIST_OPEN_WRAPPED_SHA256, UPSTREAM_VERSION } from './guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error(message); };

export async function prepareUpstream(rootArg = process.env.FOLIOWEAVE_NUTRIA_ROOT) {
  if (!rootArg || !path.isAbsolute(rootArg)) fail('Absolute upstream checkout path required');
  const root = execFileSync('realpath', [rootArg], { encoding: 'utf8' }).trim();
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10000 }).trim();
  if (git(['rev-parse', 'HEAD']) !== UPSTREAM_COMMIT) fail('Pinned upstream commit mismatch');
  if (git(['status', '--porcelain', '--untracked-files=no']) !== '') fail('Tracked upstream changes are not allowed');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'indesign-nutria-mcp' || pkg.version !== UPSTREAM_VERSION) fail('Pinned upstream package identity mismatch');

  const entryPath = path.join(root, 'dist/index.js');
  const bridgePath = path.join(root, 'dist/bridge/BridgeServer.js');
  const entry = readFileSync(entryPath);
  const originalBridge = readFileSync(bridgePath, 'utf8');
  if (sha256(entry) !== UPSTREAM_ENTRY_SHA256) fail('Built MCP entry identity mismatch');
  const componentSha256 = {};
  for (const [relative, expected] of Object.entries(UPSTREAM_LIST_OPEN_COMPONENTS)) {
    const actual = sha256(readFileSync(path.join(root, relative)));
    if (actual !== expected) fail(`Pinned read-only handler component mismatch: ${relative}`);
    componentSha256[relative] = actual;
  }
  const handlerSource = readFileSync(path.join(root, 'dist/handlers/DocumentHandler.js'), 'utf8');
  let listOpenCode;
  try { listOpenCode = extractUpstreamReadOnlyScript(handlerSource, 'listOpen'); }
  catch { fail('Pinned read-only handler shape mismatch'); }
  const { wrapExtendScript } = await import(pathToFileURL(path.join(root, 'dist/bridge/wrapExtendScript.js')).href);
  const listOpenHash = sha256(wrapExtendScript(listOpenCode, { targetDocument: null }));
  if (listOpenHash !== UPSTREAM_LIST_OPEN_WRAPPED_SHA256) fail('Pinned read-only script identity mismatch');
  const fontHandlerPath = path.join(root, 'dist/handlers/FontHandler.js');
  const fontHandler = readFileSync(fontHandlerPath, 'utf8');
  const fontHandlerHash = sha256(fontHandler);
  if (fontHandlerHash !== UPSTREAM_FONT_LIST_HANDLER_SHA256) fail('Pinned font-list handler identity mismatch');
  let fontListCode;
  try { fontListCode = extractUpstreamReadOnlyScript(fontHandler, 'listFonts'); }
  catch { fail('Pinned font-list handler shape mismatch'); }
  const fontListHash = sha256(wrapExtendScript(fontListCode, { targetDocument: null }));
  if (fontListHash !== UPSTREAM_FONT_LIST_WRAPPED_SHA256) fail('Pinned font-list script identity mismatch');
  const existingManifestPath = path.join(root, 'dist/.folioweave-nutria-bridge-auth.json');
  if (originalBridge.includes(BRIDGE_AUTH_MARKER)) {
    const previous = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
    if (previous.format !== 1 || previous.upstreamCommit !== UPSTREAM_COMMIT ||
        previous.packageVersion !== UPSTREAM_VERSION || previous.marker !== BRIDGE_AUTH_MARKER ||
        previous.entrySha256 !== UPSTREAM_ENTRY_SHA256 ||
        previous.patchedBridgeSha256 !== UPSTREAM_BRIDGE_PATCHED_SHA256 ||
        previous.patchedBridgeSha256 !== sha256(originalBridge) ||
        (previous.fontListScriptSha256 && previous.fontListScriptSha256 !== UPSTREAM_FONT_LIST_WRAPPED_SHA256) ||
        (previous.fontListHandlerSha256 && previous.fontListHandlerSha256 !== UPSTREAM_FONT_LIST_HANDLER_SHA256) ||
        (previous.listOpenScriptSha256 && previous.listOpenScriptSha256 !== UPSTREAM_LIST_OPEN_WRAPPED_SHA256) ||
        (previous.listOpenComponents && JSON.stringify(previous.listOpenComponents) !== JSON.stringify(componentSha256))) {
      fail('Existing authenticated build manifest does not match compiled artifacts');
    }
    const upgraded = { ...previous, listOpenScriptSha256: listOpenHash, listOpenComponents: componentSha256,
      fontListScriptSha256: fontListHash, fontListHandlerSha256: fontHandlerHash };
    if (!previous.listOpenScriptSha256 || !previous.listOpenComponents || !previous.fontListScriptSha256 || !previous.fontListHandlerSha256) {
      const manifestTemp = `${existingManifestPath}.${randomBytes(8).toString('hex')}.tmp`;
      writeFileSync(manifestTemp, `${JSON.stringify(upgraded, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      chmodSync(manifestTemp, 0o600);
      renameSync(manifestTemp, existingManifestPath);
    }
    return { root, manifestPath: existingManifestPath, manifest: upgraded };
  }
  if (sha256(originalBridge) !== UPSTREAM_BRIDGE_BUILD_SHA256) fail('Built bridge source identity mismatch');
  const patchedBridge = applyBridgeAuthenticationPatch(originalBridge);
  if (patchedBridge === originalBridge) fail('Bridge authentication patch was not applied');
  if (sha256(patchedBridge) !== UPSTREAM_BRIDGE_PATCHED_SHA256) fail('Generated authenticated bridge identity mismatch');

  const tempPath = `${bridgePath}.folioweave-${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tempPath, patchedBridge, { mode: 0o600, flag: 'wx' });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, bridgePath);
  const manifest = {
    format: 1,
    upstreamCommit: UPSTREAM_COMMIT,
    packageVersion: UPSTREAM_VERSION,
    entrySha256: sha256(entry),
    originalBridgeSha256: sha256(originalBridge),
    patchedBridgeSha256: sha256(readFileSync(bridgePath)),
    listOpenScriptSha256: listOpenHash,
    listOpenComponents: componentSha256,
    fontListScriptSha256: fontListHash,
    fontListHandlerSha256: fontHandlerHash,
    marker: BRIDGE_AUTH_MARKER,
    generatedBy: 'FolioWeave prepare-upstream.mjs',
  };
  const manifestPath = existingManifestPath;
  const manifestTemp = `${manifestPath}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(manifestTemp, 0o600);
  renameSync(manifestTemp, manifestPath);
  return { root, manifestPath, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await prepareUpstream();
    process.stdout.write(JSON.stringify({
      prepared: true,
      root: result.root,
      upstreamCommit: result.manifest.upstreamCommit,
      packageVersion: result.manifest.packageVersion,
      entrySha256: result.manifest.entrySha256,
      patchedBridgeSha256: result.manifest.patchedBridgeSha256,
      listOpenScriptSha256: result.manifest.listOpenScriptSha256,
      manifestPath: result.manifestPath,
    }, null, 2) + '\n');
  } catch (error) {
    process.stderr.write(`[FolioWeave MCP] ${error instanceof Error ? error.message : 'Preparation failed'}\n`);
    process.exitCode = 1;
  }
}
