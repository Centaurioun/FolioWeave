import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { HostMcpClientError, loadHostMcpClientConfig } from './ipc-client-config.ts';
import { connectReadIpc } from './read-ipc-client.ts';
import { forwardReadIpcStdio } from './read-ipc-bridge.ts';
import type { ReadIpcClientConfig, ReadIpcFrameChannel } from './read-ipc-contract.ts';
import { createReadIpcRpcTransport } from './read-ipc-frames.ts';
import {
  formatPreflightError,
  McpPreflightError,
  preflightMcpDataDir,
  type McpDataDirSource,
  type McpPreflightErrorCode,
  type McpStdioErrorPayload,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
} from './stdio-preflight.ts';

export {
  formatPreflightError,
  McpPreflightError,
  preflightMcpDataDir,
  type McpDataDirSource,
  type McpPreflightErrorCode,
  type McpStdioErrorPayload,
  type PreflightMcpDataDirOptions,
  type ValidatedMcpDataDir,
};

export interface StartStdioMcpServerOptions extends PreflightMcpDataDirOptions {
  input?: Readable;
  output?: Writable;
  transport?: Transport;
  createTransport?: () => Transport;
}

export interface StartedStdioMcpBridge {
  preflight: ValidatedMcpDataDir;
  ipcConfig: ReadIpcClientConfig;
  close(): Promise<void>;
  done: Promise<void>;
}

async function bridgeTransportToIpcChannel(
  transport: Transport,
  channel: ReadIpcFrameChannel,
): Promise<{ close(): Promise<void>; done: Promise<void> }> {
  const ipcTransport = createReadIpcRpcTransport(channel);
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([transport.close(), ipcTransport.close()]);
    resolveDone();
  };

  transport.onmessage = (message) => {
    void ipcTransport.send(message).catch(() => { void close(); });
  };
  ipcTransport.onmessage = (message) => {
    void transport.send(message).catch(() => { void close(); });
  };
  transport.onclose = () => { void close(); };
  ipcTransport.onclose = () => { void close(); };
  transport.onerror = () => { void close(); };
  ipcTransport.onerror = () => { void close(); };

  await ipcTransport.start();
  try {
    await transport.start();
  } catch (error) {
    await close();
    throw error;
  }
  return { close, done };
}

function loadValidatedIpcConfig(
  preflight: ValidatedMcpDataDir,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): ReadIpcClientConfig {
  try {
    return loadHostMcpClientConfig({ canonicalDataDir: preflight.canonicalDataDir, env });
  } catch (error) {
    if (error instanceof HostMcpClientError) {
      throw new McpPreflightError(error.code, error.message, preflight.source);
    }
    throw error;
  }
}

async function connectHostChannel(ipcConfig: ReadIpcClientConfig, source: McpDataDirSource): Promise<ReadIpcFrameChannel> {
  try {
    return await connectReadIpc(ipcConfig);
  } catch {
    throw new McpPreflightError(
      'HOST_OFFLINE',
      'Failed to authenticate with the local FolioWeave host over Unix IPC.',
      source,
    );
  }
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<StartedStdioMcpBridge> {
  const preflight = preflightMcpDataDir({ env: options.env, homeDir: options.homeDir });
  const ipcConfig = loadValidatedIpcConfig(preflight, options.env);
  const channel = await connectHostChannel(ipcConfig, preflight.source);
  const customTransport = options.transport ?? (options.createTransport ? options.createTransport() : undefined);
  if (customTransport) {
    const bridged = await bridgeTransportToIpcChannel(customTransport, channel);
    return { preflight, ipcConfig, close: bridged.close, done: bridged.done };
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const done = forwardReadIpcStdio(channel, input, output).catch(() => {});
  return {
    preflight,
    ipcConfig,
    async close() {
      channel.close();
      await done;
    },
    done,
  };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun() && !['folioweave.js', 'folioweave.ts'].includes(path.basename(fileURLToPath(import.meta.url)))) {
  startStdioMcpServer()
    .then((bridge) => bridge.done)
    .catch((error: unknown) => {
      const payload = formatPreflightError(error);
      process.stderr.write(`${JSON.stringify(payload)}\n`);
      process.exit(1);
    });
}
