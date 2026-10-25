import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBridgeAuthenticationPatch } from '../tools/indesign-mcp/bridge-auth-patch.mjs';

const compiledBridge = `
    connections = new Set();
    async start() {
        this.wss = new WebSocketServer({
            server: this.httpServer,
            maxPayload: this.options.maxPayload,
        });
        this.wss.on('connection', (ws) => {
            this.connections.add(ws);
            ws.on('close', () => {
                this.connections.delete(ws);
            });
            ws.on('error', (err) => {
                this.connections.delete(ws);
            });
        });
    }
`;

test('compiled upstream bridge requires a bearer and reserves one authenticated peer', () => {
  const result = applyBridgeAuthenticationPatch(compiledBridge);
  assert.match(result, /FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN/);
  assert.match(result, /Unauthorized bridge client/);
  assert.match(result, /Bridge client slot is occupied/);
  assert.match(result, /this\.authorizedClientReserved = true/);
  assert.match(result, /this\.authorizedClientReserved = false/);
});

test('compiled bridge patch is idempotent', () => {
  const once = applyBridgeAuthenticationPatch(compiledBridge);
  assert.equal(applyBridgeAuthenticationPatch(once), once);
});

test('compiled bridge patch fails closed when the pinned upstream shape drifts', () => {
  assert.throws(() => applyBridgeAuthenticationPatch('unexpected upstream output'), /pinned upstream bridge shape mismatch/);
  assert.throws(() => applyBridgeAuthenticationPatch('FOLIOWEAVE_NUTRIA_BRIDGE_TOKEN'), /pinned upstream bridge shape mismatch/);
});
