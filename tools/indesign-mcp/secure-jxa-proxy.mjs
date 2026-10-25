#!/usr/bin/env node
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UPSTREAM_LIST_OPEN_WRAPPED_SHA256 } from './guard.mjs';
import { addZeroDocumentGuard, verifyNativeScriptHash } from './native-script-policy.mjs';

const root = process.env.FOLIOWEAVE_NUTRIA_ROOT;
const token = process.env.FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN;
if (!root || !path.isAbsolute(root) || !token || token.length < 40) {
  throw new Error('Authenticated bridge configuration unavailable');
}

// The upstream package exports the reviewed JXA runner and FIFO bridge proxy.
// Its WebSocket dependency and JXA driver remain inside the pinned checkout.
const upstreamProxyUrl = pathToFileURL(path.join(root, 'bridge-proxy.mjs')).href;
const { createBridgeProxy, createJxaRunner } = await import(upstreamProxyUrl);
const requireUpstream = createRequire(path.join(root, 'package.json'));
const UpstreamWebSocket = requireUpstream('ws');

// Upstream logs request identifiers and errors to stdout/stderr. Keep bridge
// payload metadata out of inherited logs; the parent observes only readiness.
console.log = () => {};
console.info = () => {};
console.warn = () => {};
console.error = () => {};

class AuthenticatedWebSocket extends UpstreamWebSocket {
  constructor(url) {
    super(url, { headers: { Authorization: `Bearer ${token}` } });
    this.once('open', () => {
      if (typeof process.send === 'function') process.send({ type: 'bridge-connected' });
    });
  }
}

const rawRunner = createJxaRunner({
  driverPath: path.join(root, 'jxa-driver.js'),
  appName: process.env.INDESIGN_APP || 'Adobe InDesign 2026',
  timeoutMs: 30000,
});
const runner = {
  run(code) {
    verifyNativeScriptHash(code, UPSTREAM_LIST_OPEN_WRAPPED_SHA256);
    return rawRunner.run(addZeroDocumentGuard(code));
  },
};
const proxy = createBridgeProxy({
  wsUrl: 'ws://127.0.0.1:8120',
  runner,
  WebSocketCtor: AuthenticatedWebSocket,
  reconnectDelayMs: 1000,
});

let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  proxy.stop();
  rawRunner.cleanup();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('exit', rawRunner.cleanup);
proxy.connect();
